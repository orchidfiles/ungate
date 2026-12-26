import { afterEach, describe, expect, it, vi } from 'vitest';

import { ToolMapper } from 'src/proxy/tool-mapper';
import { logger } from 'src/utils/logger';

describe('proxy-tool-mapper', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('logs each distinct tool mapping once', () => {
		const log = vi.spyOn(logger, 'log').mockImplementation(() => undefined);
		const first = ['Shell', 'StrReplace', 'LogOnceUnknown'].map((name) => ({ name, description: '', input_schema: {} }));
		const second = first.slice(0, 2);

		ToolMapper.map(first);
		ToolMapper.map(second);
		ToolMapper.map(first);
		ToolMapper.map(second);

		expect(log.mock.calls).toEqual([
			['[tools] mapped: Shell -> Bash, StrReplace -> Edit | dropped: LogOnceUnknown'],
			['[tools] mapped: Shell -> Bash, StrReplace -> Edit | dropped: none']
		]);
	});

	it('logs nothing when every tool passes through', () => {
		const log = vi.spyOn(logger, 'log').mockImplementation(() => undefined);

		ToolMapper.map([{ name: 'Read', description: '', input_schema: {} }]);

		expect(log).not.toHaveBeenCalled();
	});

	it('maps known aliases and creates reverse mapping', () => {
		const result = ToolMapper.map([
			{ name: 'read_file', description: '', input_schema: {} },
			{ name: 'SemanticSearch', description: '', input_schema: {} }
		]);

		expect(result.tools.map((tool) => tool.name)).toEqual(['Read', 'Grep']);
		expect(result.reverseMapping.Read).toBe('read_file');
		expect(result.reverseMapping.Grep).toBe('SemanticSearch');
	});

	it('keeps valid tools and deduplicates by suffix', () => {
		const result = ToolMapper.map([
			{ name: 'Read', description: '', input_schema: {} },
			{ name: 'read_file', description: '', input_schema: {} }
		]);

		expect(result.tools.map((tool) => tool.name)).toEqual(['Read', 'Read_1']);
		expect(result.reverseMapping.Read_1).toBe('read_file');
	});

	it('passes Cursor MCP tools through unchanged', () => {
		const names = ['CallMcpTool', 'GetMcpTools', 'CallDynamicTool', 'GetDynamicTools', 'FetchMcpResource', 'ListMcpResources'];
		const result = ToolMapper.map(names.map((name) => ({ name, description: '', input_schema: {} })));

		expect(result.tools.map((tool) => tool.name)).toEqual(names);
		expect(result.reverseMapping).toEqual({});
	});

	it('drops unknown tools', () => {
		const result = ToolMapper.map([{ name: 'UnknownTool', description: '', input_schema: {} }]);
		expect(result.tools).toHaveLength(0);
		expect(result.reverseMapping).toEqual({});
	});

	it('deduplicates repeated mapped aliases with increasing suffixes', () => {
		const result = ToolMapper.map([
			{ name: 'read_file', description: '', input_schema: {} },
			{ name: 'view_file', description: '', input_schema: {} },
			{ name: 'Read', description: '', input_schema: {} }
		]);

		expect(result.tools.map((tool) => tool.name)).toEqual(['Read', 'Read_1', 'Read_2']);
		expect(result.reverseMapping.Read).toBe('read_file');
		expect(result.reverseMapping.Read_1).toBe('view_file');
		expect(result.reverseMapping.Read_2).toBe('Read');
	});
});
