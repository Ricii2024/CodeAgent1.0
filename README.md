# My Code Agent

一个基于 DeepSeek 大模型的 **代码库阅读专家 (Codebase Reading Expert)**，通过 MCP (Model Context Protocol) 协议连接本地代码工具服务，实现对任意代码项目的智能理解和问答。

## 项目概述

本项目由两个核心组件组成：

| 组件 | 语言 | 角色 |
|------|------|------|
| `agent.py` | Python | AI 对话代理，负责与 DeepSeek 大模型交互、管理对话历史、编排工具调用 |
| `code-tools-mcp/` | Node.js | MCP 工具服务器，提供文件读取、代码搜索、目录浏览、文件写入能力 |

两者通过 **stdio 传输** 进行进程间通信 — AI 代理将大模型返回的 tool-call 请求转发给 MCP 服务器执行，再把执行结果传回大模型，循环直至产出最终回答。

## 架构图

```
┌─────────────┐     HTTP/API      ┌──────────────┐
│  用户终端    │ ◄──────────────► │  DeepSeek API │
│  (REPL)     │                   │  (云端大模型)  │
└──────┬──────┘                   └──────────────┘
       │
       │ Python asyncio
       ▼
┌─────────────────────────────────────────────────┐
│              agent.py (Python)                   │
│  ┌───────────────────────────────────────────┐  │
│  │          CodebaseExpert 类                 │  │
│  │  • 对话管理  • 工具格式转换                │  │
│  │  • 消息构建  • tool-call 循环编排          │  │
│  └───────────────┬───────────────────────────┘  │
│                  │ stdio (MCP 协议)              │
│  ┌───────────────▼───────────────────────────┐  │
│  │         ClientSession (mcp SDK)           │  │
│  └───────────────┬───────────────────────────┘  │
└──────────────────┼──────────────────────────────┘
                   │
                   ▼
┌─────────────────────────────────────────────────┐
│         code-tools-mcp/index.js (Node.js)        │
│  ┌───────────────────────────────────────────┐  │
│  │  MCP 工具集                                │  │
│  │  • read_file       文件读取 (支持分页)     │  │
│  │  • search_codebase 代码搜索 (基于 grep)    │  │
│  │  • list_directory  目录浏览                │  │
│  │  • write_file      文件写入                │  │
│  └───────────────────────────────────────────┘  │
└─────────────────────────────────────────────────┘
```

## 快速开始

### 前置条件

- **Python 3.10+** — 运行 AI 代理
- **Node.js 18+** — 运行 MCP 工具服务器
- **grep** (Windows 下需 Git Bash 或 WSL) — 代码搜索功能依赖
- **DeepSeek API Key** — 从 [platform.deepseek.com](https://platform.deepseek.com) 获取

### 安装

```bash
# 1. 克隆项目
git clone <your-repo-url> D:/my-code-agent
cd D:/my-code-agent

# 2. 安装 Python 依赖
pip install -r requirements.txt

# 3. 安装 Node.js MCP 服务依赖
cd code-tools-mcp
npm install
cd ..
```

### 配置

设置 DeepSeek API Key 环境变量：

**CMD:**
```cmd
set DEEPSEEK_API_KEY=sk-your-api-key-here
```

**PowerShell:**
```powershell
$env:DEEPSEEK_API_KEY='sk-your-api-key-here'
```

可选配置：

| 环境变量 | 默认值 | 说明 |
|----------|--------|------|
| `DEEPSEEK_MODEL` | `deepseek-chat` | DeepSeek 模型名称 |
| `AGENT_MAX_TOKENS` | `8192` | 每次回复最大 token 数 |
| `MCP_COMMAND` | `python` | MCP 服务器启动命令 |
| `MCP_ARGS` | `-m code_tools` | MCP 服务器启动参数 |

### 启动

**方式一：使用批处理脚本 (Windows)**
```cmd
start_agent.bat
```

**方式二：直接运行**
```bash
python agent.py
```

**方式三：自定义 MCP 服务器**
```bash
python agent.py node ./code-tools-mcp/index.js
```

## 使用示例

启动后进入交互式 REPL 界面，直接向 AI 专家提问：

```
📚 代码库阅读专家 (Codebase Reading Expert)
   LLM: DeepSeek  |  模型: deepseek-chat

🧑 You > 这个项目的整体架构是怎样的？

🤖 专家 > 让我先浏览项目目录结构...
          [调用 list_directory]
          [调用 read_file 查看关键文件]
          [调用 search_codebase 搜索核心逻辑]

          这是一个典型的 Web 应用，采用 MVC 分层架构...
          - src/routes/  负责路由层
          - src/controllers/  负责控制层
          - src/models/  负责数据层
          ...
```

### 内置命令

| 命令 | 说明 |
|------|------|
| `/help` | 显示帮助信息和使用示例 |
| `/clear` | 清空对话历史 |
| `/exit` | 退出程序 |

## MCP 工具集详解

### 1. `read_file` — 文件读取
读取指定文件内容，支持按行范围分页读取。自动检测文件大小并显示统计信息。

```
参数:
  file_path   - 文件路径 (绝对/相对，支持跨盘符)
  offset      - 起始行号 (可选，从1开始)
  limit       - 最大行数 (可选，配合offset分页)
```

### 2. `search_codebase` — 代码搜索
基于 grep 的递归代码搜索，支持正则表达式和文件类型过滤。

```
参数:
  query       - 搜索关键词 (支持正则)
  directory   - 搜索目录 (默认当前目录)
  include     - 文件类型过滤 (如 *.py, *.js)
```

### 3. `list_directory` — 目录浏览
列出目录内容，目录优先排序，区分文件和子目录。

```
参数:
  path        - 目录路径 (绝对/相对)
```

### 4. `write_file` — 文件写入
写入文件内容，自动创建父目录。⚠️ 会覆盖已存在的文件。

```
参数:
  path        - 目标文件路径
  content     - 要写入的文本内容
```

### 安全机制

MCP 服务器内置了系统目录保护，禁止读写以下路径：
- Windows: `C:\Windows`, `C:\Program Files`, `C:\Program Files (x86)` 等
- Unix: `/etc`, `/sys`, `/proc`, `/dev`, `/boot`, `/root` 等

## 项目结构

```
my-code-agent/
├── agent.py              # 🤖 AI 代理主程序 (Python)
│                         #    - CodebaseExpert 类
│                         #    - 对话管理与消息构建
│                         #    - MCP ↔ OpenAI 工具格式转换
│                         #    - 交互式 REPL
├── start_agent.bat       # 🚀 Windows 快速启动脚本
├── requirements.txt      # 📦 Python 依赖 (mcp, openai)
├── code-tools-mcp/       # 🔧 MCP 工具服务器 (Node.js)
│   ├── index.js          #     MCP 服务主入口
│   │                     #     注册 4 个工具: read_file, search_codebase,
│   │                     #     list_directory, write_file
│   ├── package.json      #     Node.js 项目配置
│   ├── package-lock.json #     依赖锁定文件
│   ├── README.md         #     MCP 服务文档
│   └── node_modules/     #     Node.js 依赖
└── README.md             # 📖 本文件
```

## 技术栈

| 层面 | 技术 |
|------|------|
| AI 大模型 | DeepSeek (通过 OpenAI 兼容 SDK 调用) |
| 协议 | MCP (Model Context Protocol) over stdio |
| 代理语言 | Python 3.10+ (asyncio, openai SDK, mcp SDK) |
| 工具服务 | Node.js 18+ (@modelcontextprotocol/sdk, Zod) |
| 代码搜索 | 系统 grep (Windows 需 Git Bash) |

## 常见问题

**Q: 启动后提示 "系统未安装 grep 命令"？**
A: Windows 用户需要在 Git Bash 中运行此代理，或安装 WSL。grep 是 search_codebase 工具的依赖。

**Q: 如何更换大模型？**
A: 设置环境变量 `DEEPSEEK_MODEL` 为其他模型名称，如 `deepseek-coder`。也可以修改 `agent.py` 中的 `BASE_URL` 指向其他 OpenAI 兼容的 API 端点。

**Q: 能否连接自定义的 MCP 服务器？**
A: 可以。启动时传入自定义命令：`python agent.py <command> <arg1> <arg2> ...`

## License

ISC
