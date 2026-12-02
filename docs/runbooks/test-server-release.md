# 测试服务器发布

测试服务运行在 ACK 集群。测试 API 使用 `https://test-api.hzkeyouxiang.cn`。发布前后检查 `/health/live`、`/health/ready` 与匿名访问 `/api/v1/me/status` 的结果。

## 从 test 合并到 ACK 部署

1. 提交 `test` PR，按最近一次成功部署的 SHA 更新发布清单。
2. 合并提交的 `Server CI` 通过后，由受保护 `main` 上的 `Test server release` 校验候选。显式将仓库变量 `TEST_ACK_AUTO_RELEASE` 设为 `false` 可以暂停自动触发。
3. 兼容性检查通过的候选由 Node01 构建并推到 ACR。发布使用同一个 digest 校验目标配置、迁移账本和运行时依赖，再更新测试 ACK 的四个 Deployment。Actions 摘要和 Node01 发布记录保存部署 SHA 和 digest。
4. 有待执行 SQL 或兼容项仍为 `false` 时走受审维护发布。完成迁移和服务交接后保存实际成功 SHA，供后续发布使用。手动恢复从 `main` 运行 `Test server release`，仍使用相同的 CI 和兼容性检查。

工作流、权限和宿主校验见 [ACK 发布说明](../../deploy/k8s/test-workflow.md)。发布计划、迁移和恢复约定见[标准发布](standard-release.md)。已完成的历史验收见[验收记录](../acceptance/standard-release.md)。
