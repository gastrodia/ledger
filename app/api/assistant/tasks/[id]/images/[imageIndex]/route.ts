import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { AssistantTaskError, getAssistantTaskImage } from "@/lib/assistant-tasks";

const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
type Context = { params: Promise<{ id: string; imageIndex: string }> };

export async function GET(_request: NextRequest, context: Context) {
  try {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: "未登录" }, { status: 401, headers });
    const { id, imageIndex } = await context.params;
    const image = await getAssistantTaskImage(session.userId, id, Number(imageIndex));
    const separator = image.indexOf(",");
    return new NextResponse(Buffer.from(image.slice(separator + 1), "base64"), {
      headers: { ...headers, "Content-Type": image.slice(5, image.indexOf(";")) },
    });
  } catch (error) {
    if (error instanceof AssistantTaskError) return NextResponse.json({ error: error.message }, { status: error.status, headers });
    return NextResponse.json({ error: "原截图读取失败，请重试。" }, { status: 500, headers });
  }
}
