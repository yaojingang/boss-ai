# 参与开发

使用 Node.js 24、npm 11、Docker 和 Microsoft Edge。运行 npm ci，再按 README 启动本地开发环境。

业务逻辑放 packages，apps/api 控制器仅适配协议并通过工厂注入服务。组织隔离、成员范围、私人任务和 bigint 精度均需保留。迁移编号连续，已应用文件及校验和保持不变。

功能改动先添加失败用例，再实现并执行 verify:quick。工作包完成执行 verify:daily；推送前执行 verify。部署、安装包或自启改动同时执行 test:deployment。PostgreSQL 与真实浏览器集成用例默认串行执行，覆盖率报告不能在同一目录并发生成。

测试使用 Acme、example.com、example.test 等虚构数据。客户名称、真实本机路径、配置、令牌和过程文档留在本地。提交前查看实际差异，新增公开文件同时检查发行白名单和文档链接。

项目使用 Apache-2.0，提交贡献表示按同一许可证提供所提交的内容。项目维护：猎看科技。
