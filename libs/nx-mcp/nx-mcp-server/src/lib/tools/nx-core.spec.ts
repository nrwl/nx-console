import { ToolDefinition, ToolRegistry } from '../tool-registry';
import { registerNxCoreTools } from './nx-core';

describe('nx_docs', () => {
  const registerTool = jest.fn<void, [ToolDefinition]>();
  registerNxCoreTools(
    { registerTool } as unknown as ToolRegistry,
    {} as any,
    {} as any,
  );
  const docs = registerTool.mock.calls.find(
    ([tool]) => tool.name === 'nx_docs',
  )?.[0];
  if (!docs) throw new Error('nx_docs was not registered');
  const search = () => docs.handler({ userQuery: 'how do I cache tasks' });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns matching sections', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      Response.json({
        context: {
          pageSections: [{ heading: 'Caching', content: 'Cache tasks' }],
        },
      }),
    );
    expect((await search()).content).toEqual([
      { type: 'text', text: expect.stringContaining('Cache tasks') },
    ]);
  });

  it.each([
    Response.json({ error: 'No results found.' }, { status: 500 }),
    Response.json({ context: { pageSections: [] } }),
  ])('returns a normal result for no matches (%#)', async (response) => {
    jest.spyOn(global, 'fetch').mockResolvedValue(response);
    expect(await search()).toEqual({
      content: [
        { type: 'text', text: 'No documentation sections matched this query.' },
      ],
    });
  });

  it.each([
    Response.json({ error: 'Internal error' }, { status: 500 }),
    new Response('Bad Gateway', { status: 502 }),
    new TypeError('fetch failed'),
    new DOMException('Timed out', 'AbortError'),
  ])('reports an outage as a tool error (%#)', async (failure) => {
    const fetch = jest.spyOn(global, 'fetch');
    if (failure instanceof Response) {
      fetch.mockResolvedValue(failure);
    } else {
      fetch.mockRejectedValue(failure);
    }
    expect(await search()).toEqual({
      isError: true,
      content: [
        {
          type: 'text',
          text: 'Nx docs search is unavailable right now. This does not mean there are no matching docs. Read the docs at https://nx.dev/llms.txt',
        },
      ],
    });
  });
});
