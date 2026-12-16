import * as fs from 'fs/promises';

export const MAX_YAML_FILE_SIZE_BYTES = 5 * 1024 * 1024;
const READ_CHUNK_SIZE_BYTES = 64 * 1024;

export async function readYamlFile(filePath: string): Promise<string> {
  const file = await fs.open(filePath, 'r');
  try {
    const { size } = await file.stat();
    if (size > MAX_YAML_FILE_SIZE_BYTES) {
      throw new Error(`YAML file exceeds the 5 MiB scan limit: ${filePath}`);
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (true) {
      const buffer = Buffer.allocUnsafe(
        Math.min(
          READ_CHUNK_SIZE_BYTES,
          MAX_YAML_FILE_SIZE_BYTES - totalBytes + 1
        )
      );
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }

      totalBytes += bytesRead;
      if (totalBytes > MAX_YAML_FILE_SIZE_BYTES) {
        throw new Error(`YAML file exceeds the 5 MiB scan limit: ${filePath}`);
      }
      chunks.push(buffer.subarray(0, bytesRead));
    }

    return Buffer.concat(chunks, totalBytes).toString('utf8');
  } finally {
    await file.close();
  }
}
