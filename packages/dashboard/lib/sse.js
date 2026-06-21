// Minimal Server-Sent Events bridge for App Router route handlers. `run`
// receives an emitter mirroring the agent-console protocol — `step()` for each
// lifecycle event and `result()` for the final outcome — and the handler
// returns the resulting streaming Response.
export function sseResponse(run) {
  const encoder = new TextEncoder();
  let id = 0;

  const stream = new ReadableStream({
    async start(controller) {
      const write = (event, payload) => {
        controller.enqueue(
          encoder.encode(
            `event: ${event}\nid: ${id++}\ndata: ${JSON.stringify(payload)}\n\n`,
          ),
        );
      };
      const out = {
        step: async (payload) => write("step", payload),
        result: async (payload) => write("result", payload),
      };
      try {
        await run(out);
      } catch (error) {
        try {
          write("step", {
            key: "error",
            label: error?.shortMessage || error?.message || "stream failed",
            status: "fail",
          });
          write("result", {
            ok: false,
            error: error?.shortMessage || error?.message || "stream failed",
          });
        } catch {}
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
