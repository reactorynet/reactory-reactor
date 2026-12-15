# ReadFile Macro

Reads a file from the filesystem and returns its content as a code block. Only files within the user's home directory are allowed for security reasons.

## Usage
- **Macro:** `ReadFile`
- **Props:** `{ path: string, id?: string }`
- **Returns:** File content as a code block (with optional code block id). A binary file (an image, an archive, or any file with a NUL byte in its first 8,000 bytes) returns its metadata with `binary: true` and empty content: its bytes decoded as text are of no use to a model and cannot be stored.

## Example
```json
{
  "path": "~/Documents/example.txt"
}
```
