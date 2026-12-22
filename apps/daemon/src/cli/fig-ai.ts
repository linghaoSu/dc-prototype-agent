import {
  figPlanPrompt,
  groupPrompt,
  readFigBrief,
  repairFigReply,
  directPrompt,
  parseProgram,
  type FigGroups,
  parseGroupReply,
  parseFigPlan,
  type FigEditScope,
  type FigResponse,
  type FigSource,
  type FigSampleReport,
  type FigMutation,
} from '@open-design/contracts';

type Input = {
  fetch: typeof fetch;
  base: string;
  endpoint: string;
  headers: Record<string, string>;
  project: string;
  prompt: string;
  agent: string;
  source?: FigSource['source'];
  screen?: string;
  node?: string;
  groups?: boolean;
  direct?: boolean;
};

function invalid(message: string) {
  return Response.json({ error: { code: 'INVALID_FIG_PLAN', message } }, { status: 422 });
}

// Consume only assistant text. Diagnostics, reasoning and tool events can
// contain arbitrary data and must not be interpreted as FIG edits.
function assistantText(sse: string) {
  let text = '';
  let complete = false;
  for (const frame of sse.split(/\r?\n\r?\n/)) {
    const event = frame.match(/^event: *([^\r\n]+)/m)?.[1];
    if (event !== 'agent' && event !== 'end' && event !== 'error') continue;
    const data = JSON.parse(
      frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5))
        .join('\n'),
    );
    if (event === 'error') throw Error('FIG planning failed. No change saved.');
    if (event === 'agent' && data.type === 'text_delta' && typeof data.delta === 'string') text += data.delta;
    if (event === 'end') complete = data.status === 'succeeded';
  }
  if (!complete) throw Error('Incomplete FIG plan. No change saved.');
  return text;
}

export async function planAndSaveFig(opts: Input): Promise<Response> {
  const { base, headers, endpoint, project, agent } = opts;
  const request = (path: string, body?: unknown) =>
    opts.fetch(base + path, {
      redirect: 'error',
      method: body ? 'POST' : 'GET',
      headers: body ? { ...headers, 'content-type': 'application/json' } : headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  if (opts.groups) {
    const source = opts.source ?? 'draft';
    const current = await request(endpoint + '/source?source=' + source);
    if (!current.ok) return current;
    const { markdown, digest } = (await current.json()) as FigSource;
    const ask = async (prompt: string) => {
      const raw = await runPlanner(prompt);
      if (typeof raw !== 'string') throw Error('Agent unavailable');
      return raw;
    };
    const brief = await readFigBrief(markdown, ask);
    if (opts.direct) {
      const samples = await request(endpoint + '/samples?source=' + source);
      if (!samples.ok) return samples;
      const report = (await samples.json()) as FigSampleReport;
      if (report.digest !== digest) return invalid('Requirement changed. Read again.');

      const response = await request(endpoint + '/groups?source=' + source);
      if (!response.ok) return response;
      const plan = (await response.json()) as FigGroups;
      if (plan.digest !== digest) return invalid('Requirement changed.');
      const locked = plan.groups.filter((g) => g.locked);
      if (!locked.length) return invalid('Lock groups before planning FIG nodes.');
      const targets = locked.filter((g) => g.columns.length && g.pages.some((p) => !p.later));
      const pages = [];
      for (const target of targets) {
        const part = await repairFigReply(ask, directPrompt(brief, [target], report, opts.prompt), (raw) =>
          parseProgram(raw, report),
        );
        pages.push(...part.pages);
      }
      return Response.json({
        expectedDigest: digest,
        groups: {
          revision: plan.revision,
          ids: targets.map((g) => g.id),
          mode: 'agent',
          program: { sourceDigest: report.sourceDigest, pages },
        },
      });
    }
    const reply = await repairFigReply(ask, groupPrompt(brief, opts.prompt), (raw) =>
      parseGroupReply(raw, markdown),
    );
    return Response.json({ digest, ...reply });
  }
  const first = await request(endpoint);
  if (!first.ok) return first;
  const { document: head, linked } = (await first.json()) as FigResponse;
  let doc = head;
  const expected = doc?.revision ?? 0;
  const source = opts.source ?? doc?.source ?? (linked ? 'feishu' : 'draft');
  let confirmed: FigSource | undefined;
  if (source === 'confirmed') {
    const snapshot = await request(endpoint + '/source?source=confirmed');
    if (!snapshot.ok) return snapshot;
    confirmed = (await snapshot.json()) as FigSource;
    if (doc?.requirement?.digest !== confirmed.digest) doc = null;
  }
  const screen = opts.screen ?? doc?.screens[0]?.id;
  const page = doc && [...doc.screens, ...(doc.states ?? [])].find((s) => s.id === screen);
  if ((screen && !page) || (opts.node && !page?.elements.some((e) => e.id === opts.node)))
    return invalid('Choose an existing FIG screen and instance.');
  const scope: FigEditScope = {
    source,
    ...(screen ? { screen } : {}),
    ...(opts.node ? { node: opts.node } : {}),
  };
  let title = doc?.title ?? '';
  if (confirmed) {
    title = confirmed.title;
    scope.expectedDigest = confirmed.digest;
  } else if (!doc || opts.source) {
    const preview = await request(endpoint + '/source?source=' + source);
    if (!preview.ok) return preview;
    const current = (await preview.json()) as FigSource;
    title = current.title;
    scope.expectedDigest = current.digest;
  } else if (doc.requirement) scope.expectedDigest = doc.requirement.digest;
  const prompt = figPlanPrompt({ scope, doc, title, prompt: opts.prompt });
  const answer = await runPlanner(prompt);
  if (typeof answer !== 'string') return answer;
  async function runPlanner(prompt: string) {
    const start = await request('/api/runs', {
      agentId: agent,
      projectId: project,
      sessionMode: 'chat',
      figPlanner: true,
      message: prompt,
      currentPrompt: prompt,
    });
    if (!start.ok) return start;
    const { runId } = (await start.json()) as { runId?: unknown };
    if (typeof runId !== 'string' || !runId || runId === '.' || runId === '..')
      return invalid('No FIG planning run returned.');
    const run = '/api/runs/' + encodeURIComponent(runId);
    const stream = await request(run + '/events');
    if (!stream.ok) return stream;
    const frames = await stream.text();
    const end = await request(run);
    if (!end.ok) return end;
    const result = (await end.json()) as { status?: string };
    if (result.status !== 'succeeded') return invalid('The planning run did not succeed. No change saved.');
    try {
      return assistantText(frames);
    } catch (error) {
      return invalid(String(error));
    }
  }
  let plan: string;
  try {
    plan = answer;
    const action = parseFigPlan(plan, doc ?? null, scope);
    if (action.action === 'clarify') return Response.json({ ...action, revision: expected });
    if (action.action === 'generate' && !scope.expectedDigest)
      return invalid('Choose --source feishu, draft or confirmed.');
  } catch (err) {
    return invalid(err instanceof Error ? err.message : 'Invalid FIG plan.');
  }
  const target = confirmed ? endpoint + '?sourceHash=' + encodeURIComponent(confirmed.digest) : endpoint;
  return request(target, { action: 'assistant', expected, scope, plan } satisfies FigMutation);
}
