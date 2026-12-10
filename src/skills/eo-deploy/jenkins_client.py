"""
Jenkins 构建发版客户端
"""
import base64
import re
import time
import requests
from typing import Optional, Dict, Any, List


class JenkinsError(Exception):
    """Jenkins 相关错误"""
    pass


class JenkinsClient:
    """Jenkins API 客户端"""

    def __init__(self, url: str, username: str, token: str):
        self.url = url.rstrip("/")
        self.auth = base64.b64encode(f"{username}:{token}".encode()).decode()
        self.headers = {"Authorization": f"Basic {self.auth}"}

    def _request(self, method: str, path: str, **kwargs) -> requests.Response:
        """发送请求"""
        url = f"{self.url}{path}"
        resp = requests.request(method, url, headers=self.headers, **kwargs)
        resp.raise_for_status()
        return resp

    def get_jobs(self) -> List[str]:
        """获取所有 job 列表"""
        resp = self._request("GET", "/api/json?tree=jobs[name,url]")
        return [job["name"] for job in resp.json().get("jobs", [])]

    def get_job_info(self, job_name: str) -> Dict[str, Any]:
        """获取 job 详情"""
        resp = self._request("GET", f"/job/{job_name}/api/json")
        return resp.json()

    def get_job_branches(self, job_name: str) -> List[str]:
        """
        获取 GitParameterDefinition 类型的 branch 参数的所有可选分支
        """
        info = self.get_job_info(job_name)
        for prop in info.get("property", []):
            if "parameterDefinitions" not in prop:
                continue
            for p in prop.get("parameterDefinitions", []):
                if p.get("name") != "branch":
                    continue
                if p.get("_class") != "net.uaznia.lukanus.hudson.plugins.gitparameter.GitParameterDefinition":
                    continue
                all_items = p.get("allValueItems") or {}
                values = all_items.get("values") or []
                return [v["value"] for v in values if "value" in v]
        return []

    def get_job_params(self, job_name: str) -> List[Dict[str, Any]]:
        """获取 job 的所有参数定义"""
        info = self.get_job_info(job_name)
        for prop in info.get("property", []):
            if "parameterDefinitions" in prop:
                return prop.get("parameterDefinitions", [])
        return []

    def trigger_build(self, job_name: str, parameters: Optional[Dict] = None) -> int:
        """
        触发构建
        返回 queue ID
        """
        if parameters:
            resp = self._request("POST", f"/job/{job_name}/buildWithParameters", data=parameters)
        else:
            resp = self._request("POST", f"/job/{job_name}/build")

        # 从 Location 头提取 queue URL
        location = resp.headers.get("Location", "")
        match = re.search(r"/queue/item/(\d+)/", location)
        if not match:
            raise JenkinsError(f"无法解析 queue ID: {location}")
        return int(match.group(1))

    def get_queue_item(self, queue_id: int) -> Dict[str, Any]:
        """获取队列项状态"""
        resp = self._request("GET", f"/queue/item/{queue_id}/api/json")
        return resp.json()

    def wait_queue_to_executable(self, queue_id: int, timeout: int = 3600) -> int:
        """
        等待队列项变成可执行状态
        返回 build number
        """
        start = time.time()
        while time.time() - start < timeout:
            try:
                item = self.get_queue_item(queue_id)
            except requests.exceptions.HTTPError as e:
                if e.response.status_code == 404:
                    raise JenkinsError(f"队列项 {queue_id} 不存在或已取消")
                raise

            # cancelled 状态
            if item.get("cancelled"):
                raise JenkinsError(f"队列项 {queue_id} 已被取消")

            # 还没有可执行的 build（前面有任务在排队）
            executable = item.get("executable")
            if executable:
                build_url = executable.get("url", "")
                match = re.search(r"/(\d+)/$", build_url)
                if match:
                    return int(match.group(1))

            time.sleep(2)

        raise JenkinsError(f"等待队列项 {queue_id} 超时")

    def get_build_info(self, job_name: str, build_number: int) -> Dict[str, Any]:
        """获取构建详情"""
        resp = self._request("GET", f"/job/{job_name}/{build_number}/api/json")
        return resp.json()

    def is_building(self, job_name: str, build_number: int) -> bool:
        """检查是否正在构建"""
        info = self.get_build_info(job_name, build_number)
        return info.get("building", False)

    def get_build_result(self, job_name: str, build_number: int) -> Optional[str]:
        """获取构建结果"""
        return self.get_build_info(job_name, build_number).get("result")

    def get_build_console(self, job_name: str, build_number: int) -> str:
        """获取构建日志"""
        resp = self._request("GET", f"/job/{job_name}/{build_number}/consoleText")
        return resp.text

    def stop_build(self, job_name: str, build_number: int) -> bool:
        """
        停止/取消正在执行的构建
        返回是否成功发送停止请求
        """
        try:
            self._request("POST", f"/job/{job_name}/{build_number}/stop")
            return True
        except requests.exceptions.HTTPError as e:
            if e.response.status_code == 404:
                # 构建可能已经完成
                return False
            raise JenkinsError(f"停止构建失败: {e}")

    def cancel_queue_item(self, queue_id: int) -> bool:
        """
        取消队列中的构建任务
        """
        try:
            self._request("POST", f"/queue/cancelItem?id={queue_id}")
            return True
        except requests.exceptions.HTTPError as e:
            if e.response.status_code == 404:
                return False
            raise JenkinsError(f"取消队列项失败: {e}")

    def wait_build_complete(self, job_name: str, build_number: int, timeout: int = 3600) -> str:
        """
        等待构建完成
        返回构建结果
        """
        start = time.time()
        while time.time() - start < timeout:
            try:
                info = self.get_build_info(job_name, build_number)
            except requests.exceptions.HTTPError:
                time.sleep(2)
                continue

            if not info.get("building", False):
                result = info.get("result")
                if result is None:
                    raise JenkinsError(f"构建 #{build_number} 状态异常: result=None")
                return result

            time.sleep(5)

        raise JenkinsError(f"等待构建 #{build_number} 完成超时")

    def trigger_and_wait(self, job_name: str, parameters: Optional[Dict] = None, timeout: int = 3600) -> Dict[str, Any]:
        """
        触发构建并等待完成
        完整流程：触发 -> 等待队列 -> 等待构建 -> 返回结果
        """
        # 1. 触发构建，获取 queue ID
        queue_id = self.trigger_build(job_name, parameters)
        print(f"  [队列] {job_name} 已入队 queue_id={queue_id}", flush=True)

        # 2. 等待队列项变成可执行，获取真正的 build number
        build_number = self.wait_queue_to_executable(queue_id, timeout=timeout)
        print(f"  [构建] {job_name} 开始执行 build=#{build_number}", flush=True)

        # 3. 等待构建完成
        result = self.wait_build_complete(job_name, build_number, timeout=timeout)
        print(f"  [完成] {job_name} build=#{build_number} result={result}", flush=True)

        # 4. 获取日志
        console = self.get_build_console(job_name, build_number)

        return {
            "job": job_name,
            "queue_id": queue_id,
            "build_number": build_number,
            "result": result,
            "console": console,
        }


# 默认客户端实例
_default_client: Optional[JenkinsClient] = None


def init(url: str, username: str, token: str) -> JenkinsClient:
    """初始化默认客户端"""
    global _default_client
    _default_client = JenkinsClient(url, username, token)
    return _default_client


def get_client() -> JenkinsClient:
    """获取默认客户端"""
    if _default_client is None:
        raise Exception("请先调用 init() 初始化 Jenkins 客户端")
    return _default_client
