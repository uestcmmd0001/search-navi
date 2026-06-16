# searchguige

通用网页导航爬虫助手的第一版服务骨架。它负责维护业务系统配置，使用 Playwright 打开系统并采集导航菜单，后续可接入 LLM 做页面理解、菜单语义匹配和别名生成。

## 当前能力

- 新增/查询业务系统配置
- 触发导航扫描任务
- 使用 Playwright 打开页面、可选自动登录
- 启发式/LLM 辅助选择主导航容器
- 遍历 `nav`、`aside`、菜单类容器中的多级链接和按钮
- 记录菜单层级、父级路径、顺序、URL、route、iframe URL、resolved URL 和原始证据
- 将完整菜单树记录存入 SQLite
- 根据系统名和关键词查询已存菜单

## 启动

```bash
npm install
npm run dev
```

默认端口：`3100`。

## 示例

新增系统：

```bash
curl -X POST http://localhost:3100/api/systems \
  -H 'content-type: application/json' \
  -d '{
    "name": "示例系统",
    "code": "demo",
    "baseUrl": "https://example.com",
    "loginType": "none"
  }'
```

触发扫描：

```bash
curl -X POST http://localhost:3100/api/navigation-scan/query \
  -H 'content-type: application/json' \
  -d '{
    "command": "扫描示例系统，登录后点击入口，获取顶部导航结构"
  }'
```

查询树形菜单：

```bash
curl 'http://localhost:3100/api/menus/tree?systemName=示例系统'
```

查询单个菜单：

```bash
curl -X POST http://localhost:3100/api/menu-discovery/query \
  -H 'content-type: application/json' \
  -d '{
    "command": "查一下示例系统的首页地址"
  }'
```

查询菜单：

```bash
curl 'http://localhost:3100/api/menus?systemName=示例系统&keyword=首页'
```

## 后续扩展点

- 接入真实 LLM provider，实现页面类型判断、主导航识别、菜单语义 rerank。
- 增加人工登录模式，保存 Playwright `storageState`。
- 增加 iframe、微前端、hash route 的更强 URL 验证。
- 增加后台管理页面和人工校正。
