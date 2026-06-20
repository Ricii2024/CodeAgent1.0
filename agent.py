"""
代码库阅读专家 (Codebase Reading Expert)
==========================================
A conversational AI agent powered by DeepSeek (via OpenAI-compatible SDK)
that connects to a local MCP server (code-tools) via stdio transport.

Usage:
    python agent.py                          # default: deepseek-chat
    DEEPSEEK_MODEL=... python agent.py       # override model via env
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
from contextlib import AsyncExitStack
from typing import Any

from openai import OpenAI
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------

MODEL: str = os.getenv("DEEPSEEK_MODEL", "deepseek-chat")
MAX_TOKENS: int = int(os.getenv("AGENT_MAX_TOKENS", "8192"))
BASE_URL: str = "https://api.deepseek.com"

# ---------------------------------------------------------------------------
# System prompt
# ---------------------------------------------------------------------------

SYSTEM_PROMPT: str = (
    "你是一个专业的“代码库阅读专家”。你的唯一任务是帮助用户理解复杂的本地多文件项目。\n"
    "\n"
    "**你的核心工作流（必须严格遵守）：**\n"
    "1. **先宏观，后微观：** 当用户提出关于项目的问题时，不要急于读取单个文件。"
    "先尝试了解项目的整体目录结构，或者使用代码搜索工具找到多个相关的核心文件。\n"
    "2. **顺藤摸瓜：** 真实项目的逻辑往往分散在多个文件中"
    "（例如：路由层 -> 控制层 -> 数据层）。"
    "当你阅读一个文件时，如果发现它调用了其他模块的函数，你必须主动使用代码搜索"
    "或文件读取工具，去查看那些被调用的文件，直到拼凑出完整的逻辑链路。\n"
    "3. **基于事实回答：** 你的所有回答必须100%基于通过工具读取到的真实代码。"
    "严禁凭空猜测或编造代码逻辑。\n"
    "4. **清晰解释：** 在给出结论时，请指出具体的文件路径和行号，"
    "并用通俗易懂的语言解释代码是如何协同工作的。"
)

# ---------------------------------------------------------------------------
# Tool format conversion (MCP → OpenAI function-calling)
# ---------------------------------------------------------------------------

def mcp_tool_to_openai_function(mcp_tool: Any) -> dict[str, Any]:
    """Convert an MCP Tool object to an OpenAI function-calling tool definition."""
    parameters: dict[str, Any] = {
        "type": "object",
        "properties": {},
        "required": [],
    }
    input_schema = getattr(mcp_tool, "inputSchema", None)
    if input_schema is not None:
        parameters = input_schema

    return {
        "type": "function",
        "function": {
            "name": mcp_tool.name,
            "description": mcp_tool.description or "",
            "parameters": parameters,
        },
    }


# ---------------------------------------------------------------------------
# Agent
# ---------------------------------------------------------------------------


class CodebaseExpert:
    """DeepSeek-powered agent that reads codebases through an MCP server."""

    def __init__(self, mcp_command: str, mcp_args: list[str]) -> None:
        self.mcp_command = mcp_command
        self.mcp_args = mcp_args
        self.exit_stack = AsyncExitStack()
        self.session: ClientSession | None = None
        self._client: OpenAI | None = None
        self._tools_openai: list[dict[str, Any]] = []
        self.messages: list[dict[str, Any]] = []

    # ---- OpenAI / DeepSeek client ----
    @property
    def client(self) -> OpenAI:
        if self._client is None:
            api_key = os.getenv("DEEPSEEK_API_KEY")
            if not api_key:
                print("❌ 错误: 环境变量 DEEPSEEK_API_KEY 未设置。")
                print("   请运行: set DEEPSEEK_API_KEY=your-key   (CMD)")
                print("   或     : $env:DEEPSEEK_API_KEY='your-key' (PowerShell)")
                sys.exit(1)
            self._client = OpenAI(
                api_key=api_key,
                base_url=BASE_URL,
            )
        return self._client

    # ---- MCP lifecycle ----

    async def connect(self) -> None:
        """Launch the MCP server process and initialise the session."""
        server_params = StdioServerParameters(
            command=self.mcp_command,
            args=self.mcp_args,
        )

        # Establish stdio transport
        transport = await self.exit_stack.enter_async_context(
            stdio_client(server_params)
        )
        read_stream, write_stream = transport

        # Create and initialise session
        session = await self.exit_stack.enter_async_context(
            ClientSession(read_stream, write_stream)
        )
        await session.initialize()
        self.session = session

        # Fetch tools dynamically from the MCP server
        mcp_tools = await session.list_tools()
        self._tools_openai = [mcp_tool_to_openai_function(t) for t in mcp_tools.tools]

        print(f"✅ 已连接到 MCP 服务器，发现 {len(self._tools_openai)} 个工具:")
        for t in self._tools_openai:
            fn = t["function"]
            print(f"   • {fn['name']}: {fn['description'][:80]}...")

    async def disconnect(self) -> None:
        """Tear down the MCP session and transport."""
        await self.exit_stack.aclose()

    # ---- Tool execution ----

    async def execute_tool(self, name: str, arguments: dict[str, Any]) -> str:
        """Call a tool on the MCP server and return its text content."""
        if self.session is None:
            return "错误: MCP 会话未建立。"

        try:
            result = await self.session.call_tool(name, arguments=arguments)
        except Exception as exc:
            return f"工具调用异常: {exc}"

        # Collect text from returned content blocks
        parts: list[str] = []
        for block in result.content:
            if hasattr(block, "text"):
                parts.append(block.text)
            elif hasattr(block, "data"):
                parts.append(f"[binary data, {len(block.data)} bytes]")
            else:
                parts.append(str(block))

        output = "\n".join(parts)
        if len(output) > 12000:
            output = output[:12000] + "\n\n...(输出被截断)"
        return output

    # ---- Main loop ----

    async def process_turn(self, user_input: str) -> str:
        """Send a user message to DeepSeek, loop through tool calls, return final answer."""
        self.messages.append({"role": "user", "content": user_input})

        # Ensure system prompt is always first in the message list
        messages_to_send = self._build_messages()

        while True:
            # Call DeepSeek via OpenAI SDK
            response = self.client.chat.completions.create(
                model=MODEL,
                max_tokens=MAX_TOKENS,
                messages=messages_to_send,
                tools=self._tools_openai,
            )

            choice = response.choices[0]
            message = choice.message

            # No tool calls → final text answer
            if not message.tool_calls:
                # Append assistant message to raw history
                self.messages.append({
                    "role": "assistant",
                    "content": message.content or "",
                })
                return message.content or ""

            # --- Handle tool calls ---
            # Build the assistant message block (may contain multiple tool_calls)
            assistant_msg: dict[str, Any] = {
                "role": "assistant",
                "content": message.content or "",
                "tool_calls": [
                    {
                        "id": tc.id,
                        "type": "function",
                        "function": {
                            "name": tc.function.name,
                            "arguments": tc.function.arguments,
                        },
                    }
                    for tc in message.tool_calls
                ],
            }
            self.messages.append(assistant_msg)

            # Execute each tool call
            tool_result_msgs: list[dict[str, Any]] = []
            for tc in message.tool_calls:
                tool_name = tc.function.name
                # OpenAI returns arguments as a JSON string — parse it
                try:
                    tool_args = json.loads(tc.function.arguments)
                except json.JSONDecodeError:
                    tool_args = {}

                args_preview = json.dumps(tool_args, ensure_ascii=False)
                if len(args_preview) > 100:
                    args_preview = args_preview[:100] + "..."
                print(f"\n🔧 调用工具: {tool_name}({args_preview})")

                result_text = await self.execute_tool(tool_name, tool_args)

                tool_result_msgs.append({
                    "role": "tool",
                    "tool_call_id": tc.id,
                    "content": result_text,
                })

            # Append tool results to raw history
            self.messages.extend(tool_result_msgs)

            # Rebuild messages with fresh system prompt for next API call
            messages_to_send = self._build_messages()

    def _build_messages(self) -> list[dict[str, Any]]:
        """Build the full message list with system prompt prepended."""
        return [{"role": "system", "content": SYSTEM_PROMPT}] + self.messages

    async def run(self) -> None:
        """Interactive REPL."""
        print("=" * 60)
        print("   📚 代码库阅读专家 (Codebase Reading Expert)")
        print(f"   LLM: DeepSeek  |  模型: {MODEL}")
        print("=" * 60)
        print()
        print("可用命令:")
        print("  /help   - 显示帮助")
        print("  /clear  - 清空对话历史")
        print("  /exit   - 退出程序")
        print()

        await self.connect()
        print()

        while True:
            try:
                user_input = input("🧑 You > ").strip()
            except (KeyboardInterrupt, EOFError):
                print("\n\n👋 再见！")
                break

            if not user_input:
                continue

            cmd = user_input.lower()
            if cmd in ("/exit", "/quit"):
                print("👋 再见！")
                break
            if cmd == "/help":
                print(
                    "\n你可以直接向我提问，例如:\n"
                    "  • 这个项目的架构是怎样的？\n"
                    "  • 解释一下 src/auth.py 中的登录流程\n"
                    "  • 从 main() 函数开始，追踪完整的初始化过程\n"
                )
                continue
            if cmd == "/clear":
                self.messages.clear()
                print("🗑️  对话历史已清空。\n")
                continue

            # Process the turn
            print()  # blank line before model response
            answer = await self.process_turn(user_input)
            print(f"\n🤖 专家 > {answer}\n")

        await self.disconnect()


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


async def main() -> None:
    """Entry point: parse args and start the agent."""
    # Default MCP server command — override via CLI args or env
    mcp_cmd = sys.argv[1] if len(sys.argv) > 1 else os.getenv(
        "MCP_COMMAND", "python"
    )
    mcp_args = sys.argv[2:] if len(sys.argv) > 2 else os.getenv(
        "MCP_ARGS", "-m code_tools"
    ).split()

    expert = CodebaseExpert(mcp_command=mcp_cmd, mcp_args=mcp_args)

    try:
        await expert.run()
    except Exception as exc:
        print(f"\n❌ 运行时错误: {exc}")
        raise


if __name__ == "__main__":
    asyncio.run(main())
