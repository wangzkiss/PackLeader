"""
GitLab API 客户端
用于通过 HTTP API 操作分支、合并请求等
"""
import re
import time
import urllib.parse
import requests
from typing import Optional, Dict, Any, List


class GitLabError(Exception):
    """GitLab 相关错误"""
    pass


class GitLabClient:
    """GitLab API 客户端"""

    def __init__(self, url: str, token: str):
        self.url = url.rstrip("/")
        self.token = token
        self.headers = {"PRIVATE-TOKEN": token}

    def _request(self, method: str, path: str, **kwargs) -> requests.Response:
        """发送请求"""
        url = f"{self.url}{path}"
        resp = requests.request(method, url, headers=self.headers, timeout=30, **kwargs)
        # 区分业务错误和 HTTP 错误
        if resp.status_code == 401:
            raise GitLabError("GitLab Token 无效或过期，请检查 GITLAB_TOKEN")
        if resp.status_code == 403:
            raise GitLabError("权限不足，请检查 Token 权限范围")
        if resp.status_code == 404:
            raise GitLabError(f"资源不存在: {path}")
        return resp

    def _project_id(self, project_path: str) -> str:
        """URL 编码项目路径 (e.g. dev-energy/eoalarm -> dev-energy%2Feoalarm)"""
        return urllib.parse.quote(project_path, safe="")

    # ----------------- 项目相关 -----------------

    def list_projects(self, search: Optional[str] = None, limit: int = 20) -> List[Dict[str, Any]]:
        """
        列出项目（可搜索）
        """
        params = {"membership": True, "per_page": limit, "simple": True}
        if search:
            params["search"] = search
        resp = self._request("GET", "/api/v4/projects", params=params)
        return resp.json()

    def get_project(self, project_path: str) -> Dict[str, Any]:
        """通过路径获取项目"""
        pid = self._project_id(project_path)
        resp = self._request("GET", f"/api/v4/projects/{pid}")
        return resp.json()

    def get_project_by_id(self, project_id: int) -> Dict[str, Any]:
        """通过 ID 获取项目"""
        resp = self._request("GET", f"/api/v4/projects/{project_id}")
        return resp.json()

    # ----------------- 分支相关 -----------------

    def list_branches(self, project_path: str, search: Optional[str] = None) -> List[Dict[str, Any]]:
        """列出项目的所有分支"""
        pid = self._project_id(project_path)
        params = {"per_page": 100}
        if search:
            params["search"] = search
        resp = self._request("GET", f"/api/v4/projects/{pid}/repository/branches", params=params)
        return resp.json()

    def branch_exists(self, project_path: str, branch: str) -> bool:
        """检查分支是否存在"""
        try:
            pid = self._project_id(project_path)
            encoded_branch = urllib.parse.quote(branch, safe="")
            self._request("GET", f"/api/v4/projects/{pid}/repository/branches/{encoded_branch}")
            return True
        except GitLabError as e:
            if "资源不存在" in str(e):
                return False
            raise

    # ----------------- Merge Request 相关 -----------------

    def list_merge_requests(self, project_path: str, state: str = "opened",
                            source: Optional[str] = None,
                            target: Optional[str] = None) -> List[Dict[str, Any]]:
        """
        列出 MR
        state: opened / closed / merged / all
        """
        pid = self._project_id(project_path)
        params = {"state": state, "per_page": 20}
        if source:
            params["source_branch"] = source
        if target:
            params["target_branch"] = target
        resp = self._request("GET", f"/api/v4/projects/{pid}/merge_requests", params=params)
        return resp.json()

    def create_merge_request(self, project_path: str, source: str, target: str,
                              title: Optional[str] = None,
                              description: Optional[str] = None,
                              remove_source: bool = False,
                              squash: bool = False) -> Dict[str, Any]:
        """
        创建合并请求
        返回 MR 详情
        """
        pid = self._project_id(project_path)
        body = {
            "source_branch": source,
            "target_branch": target,
            "remove_source_branch": remove_source,
            "squash": squash,
        }
        if title:
            body["title"] = title
        else:
            body["title"] = f"Merge {source} into {target}"
        if description:
            body["description"] = description

        resp = self._request("POST", f"/api/v4/projects/{pid}/merge_requests", json=body)
        # 业务错误码（非 2xx）
        if resp.status_code >= 400:
            data = resp.json() if resp.text else {}
            msg = data.get("message", resp.text)
            raise GitLabError(f"创建 MR 失败: {msg}")
        return resp.json()

    def get_merge_request(self, project_path: str, mr_iid: int) -> Dict[str, Any]:
        """获取 MR 详情"""
        pid = self._project_id(project_path)
        resp = self._request("GET", f"/api/v4/projects/{pid}/merge_requests/{mr_iid}")
        return resp.json()

    def accept_merge_request(self, project_path: str, mr_iid: int,
                              squash: bool = False,
                              remove_source: bool = False) -> Dict[str, Any]:
        """
        合并 MR（接受 MR）
        """
        pid = self._project_id(project_path)
        body = {
            "squash": squash,
            "should_remove_source_branch": remove_source,
        }
        resp = self._request("PUT", f"/api/v4/projects/{pid}/merge_requests/{mr_iid}/merge", json=body)
        data = resp.json() if resp.text else {}
        if resp.status_code >= 400:
            msg = data.get("message", resp.text)
            raise GitLabError(f"合并 MR 失败: {msg}")
        return data

    def wait_merge_request(self, project_path: str, mr_iid: int, timeout: int = 300) -> Dict[str, Any]:
        """
        等待 MR 合并完成
        返回最终的 MR 详情
        """
        start = time.time()
        while time.time() - start < timeout:
            mr = self.get_merge_request(project_path, mr_iid)
            state = mr.get("state")
            detailed_merge_status = mr.get("detailed_merge_status", "")
            if state == "merged":
                return mr
            if state == "closed":
                raise GitLabError(f"MR !{mr_iid} 已被关闭")
            # 检查详细合并状态
            if detailed_merge_status in ("conflict", "not_approved", "blocked_status",
                                          "blocked_branch", "ci_must_pass"):
                raise GitLabError(
                    f"MR !{mr_iid} 无法合并: {detailed_merge_status}\n"
                    f"请在 GitLab 页面处理: {self.url}/{project_path}/-/merge_requests/{mr_iid}"
                )
            time.sleep(3)
        raise GitLabError(f"等待 MR !{mr_iid} 合并超时")

    # ----------------- 一站式合并 -----------------

    def merge_branch(self, project_path: str, source: str, target: str,
                      title: Optional[str] = None,
                      squash: bool = False,
                      remove_source: bool = False,
                      timeout: int = 300) -> Dict[str, Any]:
        """
        一站式合并：检查分支 -> 创建 MR -> 合并 -> 等待完成
        返回最终 MR 详情（含 merge_commit_sha, state 等）
        """
        # 1. 检查项目存在
        try:
            project = self.get_project(project_path)
        except GitLabError:
            raise GitLabError(f"项目不存在: {project_path}")

        # 2. 检查分支存在
        if not self.branch_exists(project_path, source):
            raise GitLabError(f"源分支不存在: {source}")
        if not self.branch_exists(project_path, target):
            raise GitLabError(f"目标分支不存在: {target}")

        # 3. 查找是否已有同源同目标的 MR
        existing = self.list_merge_requests(
            project_path, state="opened", source=source, target=target
        )
        if existing:
            mr = existing[0]
            mr_iid = mr["iid"]
            print(f"  [复用] 已存在打开的 MR !{mr_iid}")
        else:
            # 4. 创建 MR
            mr = self.create_merge_request(
                project_path, source, target,
                title=title,
                description=f"由 EO 部署工具自动创建并合并",
                remove_source=remove_source,
                squash=squash,
            )
            mr_iid = mr["iid"]
            print(f"  [创建] MR !{mr_iid}")

        # 5. 触发合并
        try:
            result = self.accept_merge_request(
                project_path, mr_iid, squash=squash, remove_source=remove_source
            )
        except GitLabError as e:
            # 检查是否是"已经合并"的情况
            mr = self.get_merge_request(project_path, mr_iid)
            if mr.get("state") == "merged":
                return mr
            raise

        # 6. 等待合并完成
        final = self.wait_merge_request(project_path, mr_iid, timeout=timeout)
        return final


# 默认客户端实例
_default_client: Optional[GitLabClient] = None


def init(url: str, token: str) -> GitLabClient:
    """初始化默认客户端"""
    if not token:
        raise GitLabError(
            "未配置 GITLAB_TOKEN\n"
            "  Linux/macOS: export GITLAB_TOKEN=your_token\n"
            "  Windows PowerShell: $env:GITLAB_TOKEN = \"your_token\"\n"
            "  在 GitLab: User Settings -> Access Tokens 创建"
        )
    global _default_client
    _default_client = GitLabClient(url, token)
    return _default_client


def get_client() -> GitLabClient:
    """获取默认客户端"""
    if _default_client is None:
        raise GitLabError("请先调用 init() 初始化 GitLab 客户端")
    return _default_client