# sdd-demo

用于验证 SDD 工作台的示例项目：一个很小的优惠券服务（Node + PostgreSQL）。

| 接口 | 说明 |
| :--- | :--- |
| `GET /health` | 健康检查，同时检查数据库 |
| `POST /coupons` | 创建，参数 `name`、`stock` |
| `GET /coupons` | 按编号降序分页，默认 `page=1`、`pageSize=20`，传 `available=true` 只看还有名额的券，返回 `items`、`total`、`page`、`pageSize` |
| `GET /coupons/:id` | 查询 |
| `POST /coupons/:id/claims` | 领取，参数 `memberId`；每人一次，不超发 |
| `GET /claims?memberId=m1` | 查询会员当前已领取的全部券，`memberId` 必填，特殊字符需 URL 编码。返回 `items`，每项含 `couponId`、`name`、`claimedAt`（UTC 毫秒时间），按领取时间倒序，同一时间按券编号倒序 |
| `POST /coupons/:id/claims/cancel` | 取消领取，参数 `memberId`，退回一个名额，有余量时可再次领取 |

需要环境变量 `DATABASE_URL` 与 `BACKEND_PORT`。命令见 `package.json`。

`openspec/changes/archive/` 中的 REQ-002 与 REQ-003 在本机完成，本仓库不含当时的提交历史与测试日志，因此其中引用的提交号和 `evidence/` 文件在这里找不到。需求编号仍不得复用。
