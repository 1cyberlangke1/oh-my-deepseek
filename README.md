# Oh My DeepSeek

自用 Tampermonkey 用户脚本。为 DeepSeek 网页版添加工具调用、长期记忆、系统提示词注入等功能。

## 功能

- 工具调用（memory_save / memory_update / memory_delete）
- SSE 流处理，实时检测并执行工具调用
- 历史消息中的工具 XML 自动剥离，生成"已执行工具"折叠块
- 续跑循环（工具执行结果返回 LLM）
- `<｜System｜>` / `<｜Tool｜>` / `<｜Memory｜>` / `<｜User｜>` 标记化注入
- 长期记忆自动筛选与注入
- 工具执行结果 localStorage 持久化

## 致谢

工具调用系统参考 [DeepSeek++](https://github.com/zhu1090093659/deepseek-pp)。
