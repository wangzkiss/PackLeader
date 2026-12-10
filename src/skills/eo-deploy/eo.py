#!/usr/bin/env python3
"""
EO 部署工具 - Jenkins 打包发版 + GitLab 分支合并 v1.3

用法:
  eo build <service(s)> <branch> [--pushswr]                    # 打包
  eo deploy <service(s)> <branch> <env(s)> [--pushswr]
           [--merge-from <src> [--squash]]                       # 打包+发版
  eo redeploy <service(s)> <branch> <env(s)>
           [--merge-from <src> [--squash]]                       # 直接发版
  eo merge <service(s)> --from <src> --to <target>               # 合并分支
           [--squash] [--remove-source] [--deploy <envs>]
  eo list {services|envs}
  eo branches <service>

支持多服务/多环境 (逗号分隔):
  eo deploy alarm,workorder 2.6.0 dev
  eo deploy airflow 2.6.0 dev,test

支持多服务不同分支 (service:branch):
  eo deploy alarm:dev,workorder:2.6.0 dev
  eo deploy alarm:2.6.0,workorder:2.6.0-ticket dev,test

GitLab 合并:
  eo merge alarm --from 2.6.0.p0610 --to master
  eo merge alarm,workorder --from 2.6.0.p0610 --to master --deploy dev
  eo deploy alarm 2.6.0 dev --merge-from dev
"""
import sys
from deploy_service import (
    list_services, list_envs, list_branches,
    deploy, redeploy, run_step, parse_envs,
    merge_branches,
)
from jenkins_config import (
    BACKEND_SERVICES, DEPLOY_ENVS,
    get_build_job, get_build_params, JENKINS_URL,
    JENKINS_USER, JENKINS_TOKEN,
)
from jenkins_client import init

# 初始化 Jenkins 客户端
init(JENKINS_URL, JENKINS_USER, JENKINS_TOKEN)


def print_banner():
    print(f"""
  ╔══════════════════════════════════════╗
  ║        EO 部署工具 v1.3              ║
  ║     Jenkins + GitLab                 ║
  ╚══════════════════════════════════════╝
""")


def parse_args(args):
    """
    解析参数，分离位置参数和选项
    支持 --key value 形式和 --flag 形式
    """
    positional = []
    options = {}
    i = 0
    while i < len(args):
        a = args[i]
        if a.startswith("--"):
            key = a[2:].replace("-", "_")
            # 尝试读取下一个参数作为 value
            if i + 1 < len(args) and not args[i + 1].startswith("--"):
                # 下一个参数不是选项，作为 value
                # 但要小心：可能是位置参数（如服务名）
                # 约定：--key 后必须是 value，不能省略
                options[key] = args[i + 1]
                i += 2
            else:
                options[key] = True
                i += 1
        else:
            positional.append(a)
            i += 1
    return positional, options


def main():
    if len(sys.argv) < 2 or sys.argv[1] in ("-h", "--help", "help"):
        print_banner()
        print("用法:")
        print("  eo build <service(s)> <branch> [--pushswr]")
        print("  eo deploy <service(s)> <branch> <env(s)> [--pushswr]")
        print("        [--merge-from <src>] [--squash]")
        print("  eo redeploy <service(s)> <branch> <env(s)>")
        print("        [--merge-from <src>] [--squash]")
        print("  eo merge <service(s)> --from <src> --to <target>")
        print("        [--squash] [--remove-source] [--deploy <envs>]")
        print("  eo list {services|envs}")
        print("  eo branches <service>")
        print()
        print("服务语法:")
        print("  alarm                            # 单服务")
        print("  alarm,workorder                  # 多服务")
        print("  alarm:dev,workorder:2.6.0        # 多服务不同分支")
        print()
        print("选项:")
        print("  --pushswr              打包时推送到 SWR 私有仓库")
        print("  --merge-from <branch>  部署前先合并指定分支到目标")
        print("  --squash               合并时压缩 commit")
        print("  --remove-source        合并后删除源分支")
        print("  --from <branch>        合并源分支 (merge 命令)")
        print("  --to <branch>          合并目标分支 (merge 命令)")
        print("  --deploy <envs>        合并后自动部署 (merge 命令)")
        print("  --concurrency <n>      多服务并发数（默认 4，1=串行）")
        print()
        print("示例:")
        print("  eo build airflow 2.6.0")
        print("  eo deploy alarm 2.2.0.p0602 dev")
        print("  eo deploy airflow 2.6.0 dev,test")
        print("  eo deploy alarm:dev,workorder:2.6.0 dev")
        print("  eo deploy alarm 2.6.0 dev --pushswr")
        print("  eo redeploy airflow 2.6.0-inspection test")
        print("  eo merge alarm --from 2.6.0.p0610 --to master")
        print("  eo merge alarm,workorder --from 2.6.0.p0610 --to master --deploy dev")
        print("  eo deploy alarm 2.6.0 dev --merge-from dev")
        print("  eo branches alarm")
        return

    cmd = sys.argv[1]

    if cmd == "list":
        subtask = sys.argv[2] if len(sys.argv) > 2 else ""
        if subtask == "services":
            print(f"\n可用服务 (共 {len(BACKEND_SERVICES)} 个):")
            for s in BACKEND_SERVICES:
                print(f"  ─ {s}")
        elif subtask == "envs":
            print("\n可用环境:")
            for key, cfg in DEPLOY_ENVS.items():
                print(f"  ─ {key} ({cfg['name']})")
                for i, c in enumerate(cfg["choices"]):
                    print(f"      [{i}] {c}")
        else:
            print("用法: eo list {services|envs}")
        return

    if cmd == "branches":
        if len(sys.argv) < 3:
            print("用法: eo branches <service>")
            return
        list_branches(sys.argv[2])
        return

    if cmd == "merge":
        # eo merge <services> --from <src> --to <target> [options]
        positional, options = parse_args(sys.argv[2:])
        if not positional or "from" not in options or "to" not in options:
            print("用法: eo merge <service(s)> --from <src> --to <target>")
            print("      [--squash] [--remove-source] [--deploy <envs>]")
            return
        services = positional[0]
        merge_branches(
            services,
            source=options["from"],
            target=options["to"],
            squash=options.get("squash", False),
            remove_source=options.get("remove_source", False),
            auto_deploy_envs=parse_envs(options["deploy"]) if "deploy" in options else None,
            concurrency=int(options.get("concurrency", 4)),
        )
        return

    # build / deploy / redeploy
    positional, options = parse_args(sys.argv[2:])
    push_swr = options.get("pushswr", False)
    merge_from = options.get("merge_from")
    squash = options.get("squash", False)
    concurrency = int(options.get("concurrency", 4))

    services = positional[0] if len(positional) > 0 else ""
    branch = positional[1] if len(positional) > 1 else ""
    envs = parse_envs(positional[2]) if len(positional) > 2 else ["dev"]

    if not services or not branch:
        print("错误: 请指定服务名和分支")
        print("  eo deploy <service> <branch> <env>")
        return

    if cmd == "build":
        from deploy_service import save_log, run_parallel, tprint
        specs = []
        for spec in services.split(","):
            spec = spec.strip()
            if ":" in spec:
                s, b = spec.split(":", 1)
                specs.append((s.strip(), b.strip()))
            else:
                specs.append((spec, branch))

        def _build(item):
            s, b = item
            result = run_step(
                f"打包 {s}",
                get_build_job(s),
                get_build_params(s, b, push_swr),
            )
            try:
                save_log(action="build", service=s, branch=b, env="", result=result)
            except Exception as e:
                tprint(f"  [警告] {s} 日志保存失败: {e}")
            return result

        if len(specs) > 1 and concurrency > 1:
            print(f"\n[并发] {len(specs)} 个服务同时打包（并发数 {min(concurrency, len(specs))}）")
        run_parallel(specs, _build, concurrency)

    elif cmd == "deploy":
        deploy(services, branch, envs,
               push_swr=push_swr, merge_from=merge_from, squash=squash,
               concurrency=concurrency)

    elif cmd == "redeploy":
        redeploy(services, branch, envs,
                 merge_from=merge_from, squash=squash,
                 concurrency=concurrency)

    else:
        print(f"未知命令: {cmd}")
        print("可用命令: build, deploy, redeploy, merge, list, branches")


if __name__ == "__main__":
    main()