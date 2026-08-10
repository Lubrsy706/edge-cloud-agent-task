import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAICompatibleChatModel } from "../src/model.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OpenAICompatibleChatModel", () => {
  it("maps Agent messages and tool schemas to Chat Completions tool calls", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "call-1",
                    function: { name: "scan_recent_documents", arguments: "{\"limit\":5}" },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const model = new OpenAICompatibleChatModel(
      "https://model.example.com/v1/",
      "test-key",
      "test-model",
    );

    const result = await model.complete(
      [{ role: "user", content: "整理今天的工作" }],
      [
        {
          name: "scan_recent_documents",
          description: "扫描工作文档",
          inputSchema: { type: "object", properties: { limit: { type: "integer" } } },
        },
      ],
    );

    expect(result.toolCalls).toEqual([
      { id: "call-1", name: "scan_recent_documents", arguments: "{\"limit\":5}" },
    ]);
    const [, options] = fetchMock.mock.calls[0]!;
    const requestBody = JSON.parse(String(options.body)) as Record<string, unknown>;
    expect(requestBody).toMatchObject({ model: "test-model", tool_choice: "auto" });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://model.example.com/v1/chat/completions",
      expect.objectContaining({ method: "POST" }),
    );
  });
});
