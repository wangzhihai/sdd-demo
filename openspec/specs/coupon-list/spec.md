# coupon-list Specification

## Purpose

规定优惠券列表的查询行为：如何分页与排序、如何只看还有名额的券、参数不合法时如何处理，以及并发写入时须保持的结果一致性与只读约束。

## Requirements

### Requirement: 分页查询优惠券列表
系统 SHALL 提供 `GET /coupons`，按编号从大到小（新建的在前）分页返回优惠券，以及符合条件的总数。

#### Scenario: [REQ-003] AC-01 默认分页
- **GIVEN** 系统中有超过 20 张优惠券
- **WHEN** 不带参数调用列表接口
- **THEN** 返回 200 与 `{ items, total, page, pageSize }`，其中 `page` 为 1、`pageSize` 为 20，`items` 是编号最大的 20 张券并按编号从大到小排列，每项恰好含 `id`、`name`、`stock`、`claimed`，`total` 等于优惠券总数

#### Scenario: [REQ-003] AC-02 逐页浏览
- **GIVEN** 有多页优惠券，且翻页期间数据没有变化
- **WHEN** 以相同的 `pageSize` 从第 1 页依次查询到最后一页
- **THEN** 各页合起来恰好包含全部优惠券，不重复、不遗漏，每页的 `total` 相同，最后一页可以不满

#### Scenario: [REQ-003] AC-03 没有数据的页
- **GIVEN** 没有符合条件的优惠券，或 `page` 超过最后一页
- **WHEN** 调用列表接口
- **THEN** 返回 200，`items` 为空数组，`total` 仍为符合条件的实际总数，`page` 与 `pageSize` 为请求的值

#### Scenario: [REQ-003] AC-04 参数不合法
- **GIVEN** `page` 不是 1 到 1000000 的整数，或 `pageSize` 不是 1 到 100 的整数，或 `available` 不是 `true` 或 `false`，或其中任一参数为空值或重复出现
- **WHEN** 调用列表接口
- **THEN** 返回 400 与 `{ error }`，`error` 指明出错的参数名，不返回列表数据

### Requirement: 只看还有名额的优惠券
系统 SHALL 在 `available=true` 时，只返回并只统计 `claimed < stock` 的优惠券。

#### Scenario: [REQ-003] AC-05 筛选还有名额的券
- **GIVEN** 有的券还有名额，有的券已领完，有的券库存为 0
- **WHEN** 以 `available=true` 查询
- **THEN** 只返回还有名额的券，已领完与库存为 0 的券都不出现，`total` 与分页都按筛选后的结果计算

#### Scenario: [REQ-003] AC-06 不筛选
- **GIVEN** 同时存在还有名额与没有名额的券
- **WHEN** 不传 `available`，或传 `available=false`
- **THEN** 两种方式结果相同，都包含全部优惠券

#### Scenario: [REQ-003] AC-07 名额变化后立即生效
- **GIVEN** 一张只剩 1 个名额的券出现在 `available=true` 的结果中
- **WHEN** 该名额被成功领取后，再次以 `available=true` 查询
- **THEN** 该券不再出现，`total` 相应减 1

### Requirement: 列表结果一致且只读
系统 SHALL 保证同一次响应中的 `items` 与 `total` 来自同一时刻的数据，且查询不改变任何数据。

#### Scenario: [REQ-003] INV-01 查询与创建、领取并发
- **GIVEN** 其他请求正在不断创建和领取优惠券
- **WHEN** 同时反复查询列表，包括 `available=true`
- **THEN** 每次响应的 `items` 数量都等于按该响应的 `total`、`page`、`pageSize` 算出的应有数量；`available=true` 的结果中绝不出现 `claimed` 不小于 `stock` 的券

#### Scenario: [REQ-003] INV-02 查询不改变数据
- **GIVEN** 已有优惠券与领取记录
- **WHEN** 以合法或不合法的参数多次查询列表
- **THEN** `coupons` 与 `claims` 的内容绝不改变
