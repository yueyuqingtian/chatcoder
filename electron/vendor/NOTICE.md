# ChatCoder 桌面 Cordis 依赖声明

本目录只承载第三方运行库，不包含用户安装的插件。原有 gsap.min.js 独立于本清单。锁文件以 npm 官方源的原始 tarball SHA-512 为准；保留各包原有版权及许可说明。以下路径相对 electron/vendor/，不以本说明替代许可证。

| 包 | 版本 | 授权文本 |
| --- | --- | --- |
| @deepseek-ai/cordis | 4.0.4 | [MIT](node_modules/@deepseek-ai/cordis/LICENSE) |
| @deepseek-ai/cordis-plugin-loader | 1.0.5 | [MIT](node_modules/@deepseek-ai/cordis-plugin-loader/LICENSE) |
| @deepseek-ai/cordis-plugin-include | 1.0.9 | [MIT](node_modules/@deepseek-ai/cordis-plugin-include/LICENSE) |
| @deepseek-ai/cosmokit | 1.8.5 | [MIT](node_modules/@deepseek-ai/cosmokit/LICENSE) |
| @deepseek-ai/schemastery | 3.18.4 | [MIT](node_modules/@deepseek-ai/schemastery/LICENSE) |
| @standard-schema/spec | 1.1.0 | [MIT](node_modules/@standard-schema/spec/LICENSE) |
| semver | 7.8.6 | [ISC](node_modules/semver/LICENSE) |
| js-yaml | 4.3.3 | [MIT](node_modules/js-yaml/LICENSE) |
| argparse | 2.0.1 | [Python-2.0](node_modules/argparse/LICENSE) |

Cordis 家族对应 [DeepSeek Harness dsh-v0.2.0-rc.2 的 vendor](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.0-rc.2/vendor)，与网页界面采用的预审客户端槽位约定分开管理。
