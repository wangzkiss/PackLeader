"""
通用服务构建发版工具
支持所有后端服务发版到开发/测试/生产环境

构建日志自动保存到 logs/ 目录
"""
import os
import sys
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from pathlib import Path

# 并发打包/发版时，多个线程同时往 stdout 打日志会互相撕行；
# 用一把锁把「一个服务的一段输出」整块原子化，日志文件各写各的不用锁。
_PRINT_LOCK = threading.Lock()


def tprint(*args, **kwargs):
    """线程安全的 print：整块输出不被其他线程插队"""
    with _PRINT_LOCK:
        print(*args, **kwargs)
        sys.stdout.flush()


def run_parallel(items, worker, max_workers: int):
    """
    并发执行 worker(item)，返回 {item: result}（保持 items 顺序）。
    worker 自己捕获异常并返回带 error 的结果 dict；这里再兜一层底。
    max_workers<=1 或只有一个 item 时退化为串行（行为与旧版一致）。
    """
    results = {}
    if max_workers <= 1 or len(items) <= 1:
        for it in items:
            results[it] = worker(it)
    else:
        with ThreadPoolExecutor(max_workers=min(max_workers, len(items))) as pool:
            futs = {pool.submit(worker, it): it for it in items}
            for fut in as_completed(futs):
                it = futs[fut]
                try:
                    results[it] = fut.result()
                except Exception as e:  # 兜底：worker 没接住的异常
                    results[it] = {"service": it, "error": str(e)}
    return {it: results[it] for it in items}
from jenkins_client import init, JenkinsError
from gitlab_client import init as gitlab_init, get_client as get_gitlab_client, GitLabError
from jenkins_config import (
    JENKINS_URL, JENKINS_USER, JENKINS_TOKEN,
    GITLAB_URL, GITLAB_TOKEN,
    BACKEND_SERVICES, DEPLOY_ENVS,
    get_build_job, get_build_params, get_deploy_job, get_env_value,
    parse_service_specs, get_repo_path,
)


jenkins = init(JENKINS_URL, JENKINS_USER, JENKINS_TOKEN)

# 日志目录
LOGS_DIR = Path(__file__).parent / "logs"


def save_log(action: str, service: str, branch: str, env: str, result: dict):
    """
    保存构建/发版日志到 logs/ 目录
    文件命名: {action}_{service}_{branch}_{env}_{build#}_{时间戳}.log
    """
    LOGS_DIR.mkdir(exist_ok=True)

    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    build_num = result.get("build_number", "unknown")
    job = result.get("job", "unknown")
    result_status = result.get("result", "unknown")

    env_part = env or ""
    filename = f"{action}_{service}_{branch}_{env_part}_{build_num}_{timestamp}.log"
    filename = filename.replace("/", "_").replace("\\", "_")
    log_path = LOGS_DIR / filename

    content = f"""# 构建日志
服务: {service}
分支: {branch}
环境: {env or '-'}
操作: {action}
Job: {job}
构建号: #{build_num}
结果: {result_status}
队列ID: {result.get("queue_id", "-")}
时间: {datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
Jenkins: {JENKINS_URL}

# 控制台输出
{result.get("console", "")}
"""

    log_path.write_text(content, encoding="utf-8")
    print(f"  [日志] 已保存: logs/{filename}")
    return log_path


def run_step(name: str, job: str, params: dict, save_log_flag: bool = True,
             log_context: dict = None) -> dict:
    """
    执行单个 Job，带完整状态跟踪
    save_log_flag: 是否保存日志
    log_context: 日志上下文 {service, branch, env, action}
    """
    tprint(f"\n>>> {name}: {job}\n    参数: {params}")
    result = jenkins.trigger_and_wait(job, parameters=params)

    if save_log_flag and log_context:
        try:
            save_log(
                action=log_context.get("action", "build"),
                service=log_context.get("service", "unknown"),
                branch=log_context.get("branch", "unknown"),
                env=log_context.get("env", ""),
                result=result,
            )
        except Exception as e:
            tprint(f"  [警告] 日志保存失败: {e}")

    return result


def _run_deploy_pipeline(specs, default_branch, envs, env_choices, with_build, push_swr,
                          merge_from=None, squash=False, concurrency=4):
    """
    公共部署流水线（多服务并发：每个服务独立线程跑「打包→逐环境发版」，互不等待）

    specs: 服务规格列表 [(service, branch), ...] 或 [service, ...] 或单个字符串
    default_branch: 默认分支（当 spec 中没有指定时使用）
    envs: 环境列表
    env_choices: 环境的 env_value 选择
    with_build: True=先打包后发版, False=直接发版
    push_swr: 是否推送到 SWR 私有仓库
    merge_from: 合并源分支（执行 deploy 前先把 merge_from -> branch 合并）
    squash: 合并时是否压缩 commit
    concurrency: 并发数（<=1 串行；默认 4）
    """
    # 统一转成 [(service, branch), ...] 格式
    if isinstance(specs, str):
        specs = [specs]

    parsed = []
    for spec in specs:
        # 已是 (service, branch) 元组：直接收
        if isinstance(spec, (tuple, list)):
            service = str(spec[0]).strip()
            branch = (str(spec[1]).strip() if len(spec) > 1 and spec[1] else default_branch)
            parsed.append((service, branch))
            continue
        # 支持逗号分隔（即使没有冒号）
        if "," in spec:
            for sub in spec.split(","):
                sub = sub.strip()
                if not sub:
                    continue
                if ":" in sub:
                    service, branch = sub.split(":", 1)
                    service = service.strip()
                    branch = branch.strip() or default_branch
                else:
                    service = sub
                    branch = default_branch
                parsed.append((service, branch))
        elif ":" in spec:
            service, branch = spec.split(":", 1)
            service = service.strip()
            branch = branch.strip() or default_branch
            parsed.append((service, branch))
        else:
            parsed.append((spec.strip(), default_branch))

    # 校验服务
    for s, _ in parsed:
        if s not in BACKEND_SERVICES:
            print(f"未知服务: {s}")
            print(f"可用服务: {BACKEND_SERVICES}")
            return False

    # 0. 合并分支（如果指定）
    if merge_from:
        from gitlab_client import init as gitlab_init, get_client as get_gitlab_client
        try:
            gitlab = get_gitlab_client()
        except Exception:
            gitlab = gitlab_init(GITLAB_URL, GITLAB_TOKEN)

        print(f"\n[预合并] {merge_from} -> 各服务目标分支")

        def _pre_merge(item):
            service, branch = item
            repo_path = get_repo_path(service)
            tprint(f"\n  >>> {service} ({repo_path}): {merge_from} -> {branch}")
            try:
                mr = gitlab.merge_branch(
                    repo_path,
                    source=merge_from,
                    target=branch,
                    title=f"EO: Auto-merge {merge_from} into {branch}",
                    squash=squash,
                )
                sha = mr.get("merge_commit_sha", "")
                tprint(f"  [完成] {service} MR !{mr['iid']} 已合并: {sha[:12]}")
                return {"service": service, "ok": True}
            except GitLabError as e:
                tprint(f"  [失败] {service}: {e}")
                return {"service": service, "ok": False, "error": str(e)}

        merge_results = run_parallel(parsed, _pre_merge, concurrency)
        all_merged = all(r.get("ok") for r in merge_results.values())
        if not all_merged:
            print("\n部分合并失败，是否仍要继续打包发版？(y/N)")
            # 非交互环境（PackLeader 技能插件子进程）不能等 input：默认取消，要强行继续设 EO_FORCE_CONTINUE=1
            if not sys.stdin or not sys.stdin.isatty():
                if os.environ.get("EO_FORCE_CONTINUE") == "1":
                    print("  [非交互] EO_FORCE_CONTINUE=1，继续打包发版")
                    ans = "y"
                else:
                    print("  [非交互] 默认取消；确认要继续请带 EO_FORCE_CONTINUE=1 重试")
                    return False
            else:
                ans = input().strip().lower()
            if ans != "y":
                print("已取消")
                return False

    # 按服务分组（相同分支的服务合并展示）
    action_name = "打包+发版" if with_build else "重新发版"
    services_str = ", ".join(f"{s}({b})" for s, b in parsed)
    print(f"\n{'='*60}")
    print(f"  {action_name}: {services_str}  环境: {envs}")
    print(f"{'='*60}")

    env_choices = env_choices or {}

    # 每个服务一条独立流水线（打包→逐环境发版），多服务并发跑；
    # 同一服务内多环境仍按顺序，保证 dev→test→prod 的推进语义。
    def _pipeline(item):
        service, branch = item
        if with_build:
            try:
                result = run_step(
                    f"打包 {service}",
                    get_build_job(service),
                    get_build_params(service, branch, push_swr),
                    log_context={
                        "action": "build",
                        "service": service,
                        "branch": branch,
                        "env": "",
                    },
                )
                if result["result"] != "SUCCESS":
                    tprint(f"\n{service} 打包失败: {result['result']}")
                    return False
            except JenkinsError as e:
                tprint(f"\n{service} 打包异常: {e}")
                return False

        for env in envs:
            if env not in DEPLOY_ENVS:
                tprint(f"未知环境: {env}")
                continue
            env_cfg = DEPLOY_ENVS[env]
            choice_idx = env_choices.get(env, 0)
            env_value = (env_cfg["choices"][choice_idx]
                         if choice_idx < len(env_cfg["choices"])
                         else env_cfg["env_value"])
            service_deploy_name = f"eo_{service}"
            try:
                result = run_step(
                    f"{env_cfg['name']} 发版 {service}",
                    env_cfg["job"],
                    {
                        "branch": branch,
                        "env": env_value,
                        "service_list": service_deploy_name,
                        "service_list.value": service_deploy_name,
                    },
                    log_context={
                        "action": "deploy",
                        "service": service,
                        "branch": branch,
                        "env": env,
                    },
                )
                if result["result"] != "SUCCESS":
                    tprint(f"\n{env_cfg['name']} {service} 发版失败: {result['result']}")
                    return False
            except JenkinsError as e:
                tprint(f"\n{env_cfg['name']} {service} 发版异常: {e}")
                return False
        return True

    if len(parsed) > 1 and concurrency > 1:
        print(f"\n[并发] {len(parsed)} 个服务同时执行流水线（并发数 {min(concurrency, len(parsed))}）")
    results = run_parallel(parsed, _pipeline, concurrency)
    failed = [f"{s}({b})" for (s, b), ok in results.items() if not ok]

    print(f"\n{'='*60}")
    if failed:
        print(f"  完成，但有失败: {', '.join(failed)}")
        print(f"{'='*60}")
        return False
    print(f"  全部完成!")
    print(f"{'='*60}")
    return True


def deploy(service, branch, envs, env_choices=None, push_swr=False,
            merge_from=None, squash=False, concurrency=4):
    """打包+发版（多服务并发）"""
    return _run_deploy_pipeline(
        service, branch, envs, env_choices, with_build=True,
        push_swr=push_swr, merge_from=merge_from, squash=squash,
        concurrency=concurrency,
    )


def redeploy(service, branch, envs, env_choices=None,
             merge_from=None, squash=False, concurrency=4):
    """不打包，直接重新发版（多服务并发）"""
    return _run_deploy_pipeline(
        service, branch, envs, env_choices, with_build=False,
        push_swr=False, merge_from=merge_from, squash=squash,
        concurrency=concurrency,
    )


def list_services():
    """列出所有服务"""
    print("可用服务:")
    for s in BACKEND_SERVICES:
        print(f"  {s}")


def list_envs():
    """列出所有环境"""
    print("可用环境:")
    for key, cfg in DEPLOY_ENVS.items():
        print(f"  {key} - {cfg['name']}")
        for i, c in enumerate(cfg["choices"]):
            print(f"      [{i}] {c}")


def list_branches(service: str):
    """列出服务的可用 Git 分支"""
    if service not in BACKEND_SERVICES:
        print(f"未知服务: {service}")
        return
    job = get_build_job(service)
    print(f"加载 {job} 的分支列表...")
    branches = jenkins.get_job_branches(job)
    if not branches:
        print("(无分支或 Job 不支持 Git 参数化)")
        return
    print(f"\n{service} 可用分支 (共 {len(branches)} 个):")
    for b in branches:
        print(f"  {b}")


def merge_branches(services, source: str, target: str,
                    squash: bool = False, remove_source: bool = False,
                    auto_deploy_envs: list = None, concurrency: int = 4):
    """
    合并多个服务的分支

    services: 单个服务名 str 或 列表
    source: 源分支
    target: 目标分支
    squash: 是否压缩 commit
    remove_source: 合并后是否删除源分支
    auto_deploy_envs: 合并成功后自动部署的环境列表
    """
    # 确保 GitLab 客户端已初始化
    try:
        gitlab = get_gitlab_client()
    except GitLabError:
        gitlab = gitlab_init(GITLAB_URL, GITLAB_TOKEN)

    if isinstance(services, str):
        services = [s.strip() for s in services.split(",") if s.strip()]

    # 校验服务
    for s in services:
        if s not in BACKEND_SERVICES:
            print(f"未知服务: {s}")
            print(f"可用服务: {BACKEND_SERVICES}")
            return False

    print(f"\n{'='*60}")
    print(f"  合并分支: {', '.join(services)}")
    print(f"  {source} -> {target}")
    print(f"  选项: squash={squash}, remove_source={remove_source}")
    print(f"{'='*60}")

    def _merge(service):
        repo_path = get_repo_path(service)
        tprint(f"\n>>> {service} ({repo_path})")
        try:
            mr = gitlab.merge_branch(
                repo_path,
                source=source,
                target=target,
                title=f"EO: Merge {source} into {target}",
                squash=squash,
                remove_source=remove_source,
            )
            sha = mr.get("merge_commit_sha") or mr.get("sha", "")
            tprint(f"  [完成] {service} MR !{mr['iid']} 已合并: {sha[:12] if sha else '-'}")
            return {
                "service": service,
                "mr_iid": mr.get("iid"),
                "merge_sha": sha,
                "state": mr.get("state"),
                "web_url": mr.get("web_url"),
            }
        except GitLabError as e:
            tprint(f"  [失败] {service}: {e}")
            return {"service": service, "error": str(e)}

    if len(services) > 1 and concurrency > 1:
        print(f"\n[并发] {len(services)} 个服务同时合并（并发数 {min(concurrency, len(services))}）")
    results = list(run_parallel(services, _merge, concurrency).values())

    # 汇总
    print(f"\n{'='*60}")
    success = [r for r in results if "error" not in r]
    failed = [r for r in results if "error" in r]
    print(f"  合并完成: {len(success)} 成功, {len(failed)} 失败")
    for r in success:
        print(f"    ✓ {r['service']} MR !{r['mr_iid']}")
    for r in failed:
        print(f"    ✗ {r['service']}: {r['error']}")
    print(f"{'='*60}")

    # 自动部署：合并成功的服务一次性并发打包发版（不再逐个串行）
    if auto_deploy_envs and success:
        names = [r["service"] for r in success]
        print(f"\n合并成功，开始自动部署 {', '.join(names)} 到 {auto_deploy_envs}")
        deploy(",".join(names), target, auto_deploy_envs, concurrency=concurrency)

    return len(failed) == 0


def parse_envs(s: str):
    """解析环境名（支持逗号分隔的多环境）"""
    return [x.strip() for x in s.split(",") if x.strip()]


def main():
    if len(sys.argv) < 2 or sys.argv[1] in ("-h", "--help", "help"):
        print("用法:")
        print("  python deploy_service.py build <service(s)> <branch> [--pushswr]")
        print("  python deploy_service.py deploy <service(s)> <branch> <env(s)> [--pushswr]")
        print("  python deploy_service.py redeploy <service(s)> <branch> <env(s)>")
        print("  python deploy_service.py services")
        print("  python deploy_service.py envs")
        print("  python deploy_service.py branches <service>")
        print()
        print("服务语法 (支持 service:branch 形式):")
        print("  alarm                         # 单服务，使用默认分支")
        print("  alarm,workorder               # 多服务，使用同一分支")
        print("  alarm:dev,workorder:2.6.0     # 多服务不同分支")
        print()
        print("示例:")
        print("  python deploy_service.py build alarm 2.2.0.p0602")
        print("  python deploy_service.py build alarm,workorder 2.6.0 --pushswr")
        print("  python deploy_service.py deploy alarm 2.2.0.p0602 dev")
        print("  python deploy_service.py deploy airflow 2.6.0 dev,test")
        print("  python deploy_service.py deploy alarm:dev,workorder:2.6.0 dev,test")
        print("  python deploy_service.py redeploy alarm 2.2.0.p0602 dev")
        print("  python deploy_service.py branches alarm")
        return

    cmd = sys.argv[1]

    if cmd == "services":
        list_services()
        return
    if cmd == "envs":
        list_envs()
        return
    if cmd == "branches":
        if len(sys.argv) < 3:
            print("用法: python deploy_service.py branches <service>")
        else:
            list_branches(sys.argv[2])
        return

    # 解析 --pushswr
    push_swr = "--pushswr" in sys.argv
    args = [a for a in sys.argv[2:] if not a.startswith("--")]

    services = args[0] if len(args) > 0 else "airflow"
    branch = args[1] if len(args) > 1 else "2.6.0"
    envs = parse_envs(args[2]) if len(args) > 2 else ["dev"]

    if cmd == "build":
        for s in services.split(","):
            s = s.strip()
            b = branch
            if ":" in s:
                s, b = s.split(":", 1)
            run_step(
                f"打包 {s}",
                get_build_job(s),
                get_build_params(s, b, push_swr),
                log_context={
                    "action": "build",
                    "service": s,
                    "branch": b,
                    "env": "",
                },
            )
    elif cmd == "deploy":
        deploy(services, branch, envs, push_swr=push_swr)
    elif cmd == "redeploy":
        redeploy(services, branch, envs)
    else:
        print(f"未知命令: {cmd}")


if __name__ == "__main__":
    main()
