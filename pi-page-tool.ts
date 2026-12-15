// The panel resolves every operation against the document explicitly attached to the turn.
export default function (pi) {
  pi.registerTool({
    name: 'attached_page', label: '操作附加页面',
    description: 'Operate only the document explicitly attached to this turn. Use snapshot query, view=dialog or view=text. Reuse compact action snapshots. Check valueMatches, matched and selectionVerified. After navigation or stale refs re-read. File selection requires the user. Never retry an uncertain write.',
    parameters: { type: 'object', additionalProperties: false, required: ['op'], properties: {
      op: { type: 'string', enum: ['snapshot', 'read', 'click', 'fill', 'select', 'scroll', 'hover', 'key', 'wait'] },
      ref: { type: 'string' }, value: { type: 'string' },
      view: { type: 'string', enum: ['auto', 'dialog', 'page', 'text'] }, query: { type: 'string', maxLength: 160 },
      offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 200 },
      waitFor: { type: 'string', minLength: 1, maxLength: 500 }, returnSnapshot: { type: 'boolean' }
    } },
    async execute(_id, args, signal, _update, ctx) {
      const answer = await ctx.ui.input('attached_page', JSON.stringify(args), { signal });
      if (!answer) throw Error('页面操作已取消');
      const reply = JSON.parse(answer);
      if (reply.error) throw Error(reply.error);
      return { content: [{ type: 'text', text: JSON.stringify(reply.result) }], details: {} };
    }
  });
}
