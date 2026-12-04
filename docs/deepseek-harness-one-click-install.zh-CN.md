# Design Loom 与 DeepSeek Harness 配置

自托管分支不提供默认官方一键安装源。部署方应选择并验证兼容的 DeepSeek Harness 安装包、校验和及依赖版本；不要把历史上游安装短链接当作本项目发布入口。

1. 从你信任的提供方或部署方安装兼容的 `dsh`，确认它在 daemon 的 PATH 中。需要指定可执行文件时使用 `DSH_BIN`。
2. 按 Harness 自身说明配置模型和凭据。Design Loom 不需要读取外部 Harness 保存的密钥明文。
3. 在 Design Loom 的本地 Agent 页面重新扫描，选择 DeepSeek Harness。
4. 如果提示缺少连接组件，确认安装随包提供的兼容组件，再执行连接测试。取消确认不会安装组件。
5. 测试通过后选择该运行时实际报告的模型，再开始任务。模型请求仍会访问你选择的提供方。

兼容 profile 名称 `open-design` 与包名 `@open-design/dsh-runtime` 是协议标识，保留以兼容已有安装。源码开发者的打包、安装与探测命令见 [agent adapters](agent-adapters.md#512-deepseek-harness)。

部署验收应覆盖全新环境安装、版本探测、profile 握手、凭据配置、模型列表和一次实际任务。公开安装地址未由本项目发布和验证前，不应在用户文档中承诺一行安装。

存储与权限规则见 [自托管指南](design-loom.md) 和 [隐私说明](../PRIVACY.md)。历史发行脚本与发布格式仅用于兼容，不代表当前可用的托管下载服务。
