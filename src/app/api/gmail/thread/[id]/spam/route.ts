import { NextRequest } from "next/server";
import { setThreadSpam } from "@/lib/gmail";
import { withGmailErrorHandling } from "@/lib/api-helpers";

// { spam: true } reports the conversation as spam; { spam: false } is "Not spam".
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const body = (await req.json()) as { spam?: unknown };
  return withGmailErrorHandling(async () => {
    if (typeof body.spam !== "boolean") throw new Error("'spam' must be true or false");
    await setThreadSpam(id, body.spam);
    return { ok: true };
  });
}
