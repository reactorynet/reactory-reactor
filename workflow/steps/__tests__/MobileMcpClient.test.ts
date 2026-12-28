/**
 * Unit tests for the mobile MCP client's result normalisation (pure — no
 * transport is opened here).
 */
import { normaliseMobileToolResult } from '../mobile/mobileMcpClient';

describe('normaliseMobileToolResult', () => {
  it('parses a JSON text block (mobile_list_available_devices)', () => {
    const result = normaliseMobileToolResult({
      content: [{ type: 'text', text: '{"devices":[{"id":"sim-1"}]}' }],
    });
    expect(result.isError).toBe(false);
    expect(result.text).toBe('{"devices":[{"id":"sim-1"}]}');
    expect(result.json).toEqual({ devices: [{ id: 'sim-1' }] });
    expect(result.images).toEqual([]);
  });

  it('keeps plain text and leaves json undefined', () => {
    const result = normaliseMobileToolResult({
      content: [{ type: 'text', text: 'Pressed the button: HOME' }],
    });
    expect(result.text).toBe('Pressed the button: HOME');
    expect(result.json).toBeUndefined();
  });

  it('collects image blocks (mobile_take_screenshot)', () => {
    const result = normaliseMobileToolResult({
      content: [
        { type: 'text', text: 'Screenshot is 184x400.' },
        { type: 'image', data: 'abc==', mimeType: 'image/jpeg' },
      ],
    });
    expect(result.text).toBe('Screenshot is 184x400.');
    expect(result.images).toEqual([{ mimeType: 'image/jpeg', data: 'abc==' }]);
  });

  it('reports isError', () => {
    const result = normaliseMobileToolResult({
      isError: true,
      content: [{ type: 'text', text: 'Device "x" not found' }],
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('not found');
  });

  it('tolerates a missing/odd content array', () => {
    expect(normaliseMobileToolResult({}).text).toBe('');
    expect(normaliseMobileToolResult(null).images).toEqual([]);
  });
});
