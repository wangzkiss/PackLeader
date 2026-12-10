"""
Jenkins 任务配置
包含所有后端构建任务和发版任务的配置

认证信息读取优先级:
  1. 环境变量 JENKINS_TOKEN / JENKINS_USER / JENKINS_URL / GITLAB_TOKEN / GITLAB_URL
  2. 代码中的默认值（仅供本地开发使用）
"""
import os
from typing import List, Dict, Tuple, Optional

# Jenkins 服务器配置（可被环境变量覆盖）
JENKINS_URL = os.environ.get("JENKINS_URL", "http://10.1.10.141:8080/")
JENKINS_USER = os.environ.get("JENKINS_USER", "wangzhaowen")
# Token 只从环境变量读取（PackLeader 技能插件在设置面板配置后注入），源码里不留凭据
JENKINS_TOKEN = os.environ.get("JENKINS_TOKEN", "")

# GitLab 配置（必须从环境变量读取 Token，不提供默认值）
GITLAB_URL = os.environ.get("GITLAB_URL", "http://10.1.1.217/")
GITLAB_TOKEN = os.environ.get("GITLAB_TOKEN", "")
GITLAB_NAMESPACE = "dev-energy"
GITLAB_USER = os.environ.get("GITLAB_USER", "wangzhaowen")

# 所有后端服务
BACKEND_SERVICES = [
    "airflow",
    "alarm",
    "authmgr",
    "carbon",
    "device",
    "deviceaccesshw",
    "deviceaccesslinksoft",
    "devicecontrolhw",
    "devicecontrollinksoft",
    "devicedataadapterhw",
    "devicedataadapterlinksoft",
    "energy",
    "environment",
    "file",
    "gateway",
    "identification",
    "iotda",
    "log",
    "message",
    "oneaccess",
    "public",
    "report",
    "space",
    "strategy",
    "tenant",
    "thirdauthentication",
    "user",
    "workorder",
]

# 发版环境配置
DEPLOY_ENVS = {
    "dev": {
        "job": "eo_deploy_env_dev",
        "env_value": "dev_10.1.10.125",
        "name": "开发环境",
        "choices": ["dev_10.1.10.125"],
    },
    "test": {
        "job": "eo_deploy_env_test",
        "env_value": "标准版-saastest_10.1.10.147",
        "name": "测试环境",
        "choices": [
            "标准版-saastest_10.1.10.147",
            "国网测试中心测试-lgyszx_10.218.0.3",
        ],
    },
    "prod": {
        "job": "eo_deploy_env_prod",
        "env_value": "标准版-saas生产_113.45.146.23",
        "name": "生产环境",
        "choices": [
            "标准版-saas生产_113.45.146.23",
            "国网一采部署测试_10.216.0.113",
        ],
    },
}

# 默认构建参数
DEFAULT_BUILD_PARAMS = {"branch": "dev", "pushswr": False}


def get_build_job(service: str) -> str:
    """获取服务的构建 Job 名称"""
    return f"eo_build_{service}"


def get_deploy_job(env: str) -> str:
    """获取环境的发版 Job 名称"""
    return DEPLOY_ENVS[env]["job"]


def get_env_value(env: str, choice_index: int = 0) -> str:
    """获取环境的 env 参数值"""
    return DEPLOY_ENVS[env]["choices"][choice_index]


def get_build_params(service: str, branch: str, push_swr: bool = False) -> dict:
    """
    获取服务的构建参数
    push_swr: 是否推送到 SWR 私有仓库（airflow 不支持此参数）
    """
    params = {"branch": branch}
    # airflow 不支持 pushswr 参数
    if service != "airflow":
        params["pushswr"] = push_swr
    return params


def parse_service_spec(spec: str) -> Tuple[str, Optional[str]]:
    """
    解析服务规格
    "alarm" -> ("alarm", None)
    "alarm:dev" -> ("alarm", "dev")
    "alarm:2.6.0" -> ("alarm", "2.6.0")
    """
    if ":" in spec:
        service, branch = spec.split(":", 1)
        return service.strip(), branch.strip() or None
    return spec.strip(), None


def parse_service_specs(specs: str) -> List[Tuple[str, Optional[str]]]:
    """
    解析多个服务规格（逗号分隔）
    "alarm,workorder" -> [("alarm", None), ("workorder", None)]
    "alarm:dev,workorder:2.6.0" -> [("alarm", "dev"), ("workorder", "2.6.0")]
    """
    return [parse_service_spec(s) for s in specs.split(",") if s.strip()]


def get_repo_path(service: str) -> str:
    """
    获取服务的 GitLab 仓库路径
    alarm -> dev-energy/eoalarm
    """
    # 自定义映射（处理命名不规则的服务）
    custom_map = {
        "authmgr": "eoauthmgr",
        "identification": "eoidentification",
        "iotda": "eoiotda",
        "message": "eomessage",
        "oneaccess": "eooneaccess",
        "thirdauthentication": "eothirdauthentication",
        "user": "eouser",
    }
    repo_name = custom_map.get(service, f"eo{service}")
    return f"{GITLAB_NAMESPACE}/{repo_name}"
