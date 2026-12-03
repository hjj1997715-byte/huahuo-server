# Node01 测试声纹发布入口

在目标测试 Node01 上，沿用现有测试构建账号和受保护的宿主控制目录。将审核过的 `release-from-node01.sh`、`render.py` 和同一审定版本的 `services/voiceprint/k8s.yaml` 安装在同一目录。宿主目录及这三个文件只允许控制面维护者修改。上线新版部署清单时需同步审核并安装模板。工作节点入站参数只有一个完整的小写 Git SHA。

已保存的云助手命令加入下列入口，沿用现有 Server 测试运维环境加载方式。由受保护工作流校验 `kyriswu/huahuo-server` 的 `test` push CI 成功且 SHA 一致后调用。命令权限仅授给该工作流所用的既有测试发布角色，并绑定测试 Node01。固定命令直接用 `exec` 把本机 shell 替换成只读一个参数的进程。云助手参数只出现在带引号的 stdin 中，宿主只接受一行 40 位小写十六进制 SHA。将示例中的可执行文件路径换成宿主已审核的固定安装路径。

```bash
#!/usr/bin/env bash
set -euo pipefail
exec /bin/bash -c '
  IFS= read -r sha && [[ "$sha" =~ ^[a-f0-9]{40}$ ]] || exit 2
  if IFS= read -r extra; then exit 2; fi
  exec /bin/bash /opt/huahuo-test-ack/control/voiceprint/release-from-node01.sh "$sha"
' <<'HUAHUO_TEST_SHA'
{{sha}}
HUAHUO_TEST_SHA
```

| 宿主变量 | 使用方式 |
| --- | --- |
| `HUAHUO_TEST_SOURCE_CHECKOUT` | 已获准读取 `kyriswu/huahuo-server` 的专用 Git checkout。构建输入只取该 SHA 下的 `services/voiceprint`。 |
| `HUAHUO_TEST_ACK_CONTEXT` | 现有已核验的测试 ACK context，业务命名空间固定为 `ns-applications`。 |
| `HUAHUO_TEST_ACR_REPOSITORY` | 现有 Server 的北京 ACR VPC 仓库全路径。从集群复查正在运行的 API 和 Worker 镜像均属于该仓库。 |
| `HUAHUO_TEST_ACK_STATE_DIR` | 可选，共用现有宿主状态目录，默认 `/var/lib/huahuo-test-ack`。只在其 `voiceprint/` 子目录保留运行日志、锁及按 SHA 和架构区分的镜像摘要。 |

沿用 Node01 现有 Git、Buildx、kubectl、jq、Python 3、flock 与 curl。命令需要对节点和相关 Deployment、Pod 具备只读查询权限，对 `ns-applications` 内的 `huahuo-voiceprint` 管理 Deployment、Service、NetworkPolicy 及首次使用的凭证，可向声纹 Pod 建立短期 loopback port-forward。它检查当前 API/Worker 就绪节点的操作系统、架构、污点及所属节点池，同 FunASR、Docling 的按需池比对，通过后才构建。副本无法调度时参考 Kubernetes 事件中的 CPU、内存可用量。

镜像标签为 `voiceprint-<sha>`，发布按 digest。部署前先做服务端 dry-run，再按网络策略、Service、Deployment 的顺序应用。已有同名 Secret 原样复用，首次生成的 Bearer token 通过 stdin 写入 Kubernetes。复跑复用同一架构已记录的 digest，云端标签和已记录的 digest 一致才继续。成功回执包含 `version`、`sha`、`status=deployed`、`digest`，在 rollout、就绪和未认证返回 401 验证全部通过后输出。错误记录在 Node01 状态目录的权限受限文件中。单独部署不执行 Server 角色更新或数据库迁移。

本地可运行 `python3 -B deploy/k8s/voiceprint/test_release.py` 验证固定目标、镜像构建、Secret 重试、应用顺序和回执。测试用替身运行，不连接云端。
