/** Render deferred-tool references for providers that cannot expand them. */
export function toolReferencesAsText<T extends { role?: string; content?: unknown }>(
  messages: T[],
  declared: ReadonlySet<string>
): T[] {
  return messages.map((message) => {
    if (message.role !== "user" || !Array.isArray(message.content)) return message;
    const content = message.content.map((block: any) => {
      if (block?.type !== "tool_result" || !Array.isArray(block.content)) return block;
      const items = block.content.flatMap((item: any) => {
        if (item?.type !== "tool_reference") return [item];
        if (typeof item.tool_name !== "string" || item.tool_name === "") return [];
        const name = item.tool_name;
        return [
          {
            type: "text",
            text: declared.has(name)
              ? `Loaded: ${name}. It is in your tool list now.`
              : `Not loaded: ${name}. It is not in your tool list.`,
          },
        ];
      });
      return { ...block, content: items };
    });
    return { ...message, content };
  });
}
