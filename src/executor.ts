import { spawn, spawnSync } from 'child_process';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { accessSync, constants, existsSync, readFileSync } from 'fs';
import type { SwiftResponse } from './types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Find the @johnhenry/apple-foundation-models package root directory
 * This works even when the code is bundled into another package
 *
 * NOTE: checks both the current scoped name and the pre-rename unscoped
 * name ('apple-foundation-models') so this still resolves correctly if
 * walked up through an older install, a bundler that preserves the old
 * package.json verbatim, or a consumer that hasn't migrated its own
 * node_modules yet.
 */
function findPackageRoot(): string {
  // Start from current directory and walk up to find node_modules/@johnhenry/apple-foundation-models
  let currentDir = __dirname;

  // Try up to 10 levels up (should be more than enough)
  for (let i = 0; i < 10; i++) {
    // Check if we're inside the @johnhenry/apple-foundation-models package
    const packageJsonPath = join(currentDir, 'package.json');
    if (existsSync(packageJsonPath)) {
      try {
        // On some systems, we might not have read permission, so wrap in try-catch
        const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8'));
        if (
          packageJson.name === '@johnhenry/apple-foundation-models' ||
          packageJson.name === 'apple-foundation-models'
        ) {
          return currentDir;
        }
      } catch {
        // Ignore and continue searching
      }
    }

    // Check for node_modules/@johnhenry/apple-foundation-models (and the
    // pre-rename unscoped path, for the same reason as above)
    const scopedNodeModulesPath = join(currentDir, 'node_modules', '@johnhenry', 'apple-foundation-models');
    if (existsSync(scopedNodeModulesPath)) {
      return scopedNodeModulesPath;
    }
    const nodeModulesPath = join(currentDir, 'node_modules', 'apple-foundation-models');
    if (existsSync(nodeModulesPath)) {
      return nodeModulesPath;
    }

    // Move up one directory
    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) {
      // Reached root, can't go further
      break;
    }
    currentDir = parentDir;
  }

  // Fallback to relative path from __dirname (works in non-bundled scenarios)
  return join(__dirname, '..');
}

/**
 * Get the path to the Swift executable
 */
export function getSwiftExecutablePath(): string {
  // Swift Package Manager creates architecture-specific directories
  // Format: .build/{arch}-{os}-{sdk}/{configuration}/ExecutableName
  const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  const platform = `${arch}-apple-macosx`;

  // Find the package root (works even when bundled)
  const packageRoot = findPackageRoot();

  // Build paths relative to package root
  const productionArchPath = join(packageRoot, 'swift', '.build', platform, 'release', 'AppleFoundationModelsWrapper');
  const debugArchPath = join(packageRoot, 'swift', '.build', platform, 'debug', 'AppleFoundationModelsWrapper');
  const productionPath = join(packageRoot, 'swift', '.build', 'release', 'AppleFoundationModelsWrapper');
  const debugPath = join(packageRoot, 'swift', '.build', 'debug', 'AppleFoundationModelsWrapper');

  // Try paths in order: production with arch, debug with arch, production without arch, debug without arch
  const paths = [productionArchPath, debugArchPath, productionPath, debugPath];

  for (const path of paths) {
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // Try next path
    }
  }

  // If none found, return the first path (will fail with better error message)
  return productionArchPath;
}

/**
 * Execute a command via the Swift wrapper
 */
export async function executeSwiftCommand<T = any>(
  action: string,
  parameters?: Record<string, any>
): Promise<T> {
  const executablePath = getSwiftExecutablePath();

  const command = {
    action,
    parameters: parameters || {},
  };

  const commandJson = JSON.stringify(command);

  return new Promise((resolve, reject) => {
    const child = spawn(executablePath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    // Decode as a stream so a character split across two reads stays intact
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (data) => {
      stdout += data;
    });

    child.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    child.on('error', (error) => {
      reject(new Error(`Failed to spawn Swift process: ${error.message}`));
    });

    child.on('close', (code) => {
      if (stderr) {
        console.error('Swift stderr:', stderr);
      }

      let response: SwiftResponse<T> | undefined;
      let parseError: unknown;
      try {
        response = JSON.parse(stdout);
      } catch (error) {
        parseError = error;
      }

      // The wrapper reports failures on stdout, with or without a non-zero exit
      if (response && !response.success) {
        reject(new Error(response.error || 'Unknown error from Swift wrapper'));
        return;
      }

      if (code !== 0) {
        reject(new Error(`Swift process exited with code ${code}`));
        return;
      }

      if (!response) {
        reject(new Error(`Failed to parse Swift response: ${parseError instanceof Error ? parseError.message : 'Unknown error'}`));
        return;
      }

      resolve(response.data as T);
    });

    // Write command to stdin and close
    child.stdin.on('error', () => {}); // reported by 'error' / 'close' above
    child.stdin.write(commandJson + '\n');
    child.stdin.end();
  });
}

/**
 * Execute a command and block until it finishes (for synchronous getters).
 * Returns undefined if the command could not be run or did not succeed.
 */
export function executeSwiftCommandSync<T = any>(
  action: string,
  parameters?: Record<string, any>
): T | undefined {
  const { stdout } = spawnSync(getSwiftExecutablePath(), [], {
    input: JSON.stringify({ action, parameters: parameters || {} }) + '\n',
    encoding: 'utf8',
    timeout: 10000,
  });

  try {
    const response: SwiftResponse<T> = JSON.parse(stdout);
    return response.success ? response.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Execute a streaming command via the Swift wrapper
 * Yields chunks as they arrive
 *
 * IMPLEMENTATION NOTE: This function reads stdout line-by-line, parsing each line
 * as a separate JSON response. The Swift wrapper outputs single-line JSON for each
 * chunk (using printCompactResponse) to enable this streaming architecture.
 * Protocol: {"success":true,"data":{"chunk":"text","done":false}}
 */
export async function* executeSwiftStreamCommand(
  action: string,
  parameters?: Record<string, any>
): AsyncIterableIterator<string> {
  const executablePath = getSwiftExecutablePath();

  const command = {
    action,
    parameters: parameters || {},
  };

  const commandJson = JSON.stringify(command);

  const child = spawn(executablePath, [], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderr = '';
  let buffer = '';
  let spawnError: Error | undefined;

  // Listen before reading, so neither event can be missed
  child.on('error', (error) => {
    spawnError = error;
  });
  const closed = new Promise<number | null>((resolve) => {
    child.on('close', resolve);
  });

  child.stderr.on('data', (data) => {
    stderr += data.toString();
  });

  // Write command to stdin and close
  child.stdin.on('error', () => {}); // reported below
  child.stdin.write(commandJson + '\n');
  child.stdin.end();

  const parseLine = (line: string): SwiftResponse<{ chunk: string; done: boolean }> => {
    let response: SwiftResponse<{ chunk: string; done: boolean }>;
    try {
      response = JSON.parse(line);
    } catch (error) {
      throw new Error(`Failed to parse streaming response: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }

    if (!response.success) {
      throw new Error(response.error || 'Unknown error from Swift wrapper');
    }
    return response;
  };

  try {
    // Process stdout line by line
    child.stdout.setEncoding('utf8');
    for await (const data of child.stdout) {
      buffer += data;

      // Split by newlines and process complete lines
      const lines = buffer.split('\n');
      buffer = lines.pop() || ''; // Keep incomplete line in buffer

      for (const line of lines) {
        if (!line.trim()) continue;

        const response = parseLine(line);

        if (response.data?.done) {
          // Stream is complete
          return;
        }

        if (response.data?.chunk) {
          yield response.data.chunk;
        }
      }
    }

    const exitCode = await closed;

    if (spawnError) {
      throw new Error(`Failed to spawn Swift process: ${spawnError.message}`);
    }

    // A last line without a newline can still carry an error
    if (buffer.trim()) {
      parseLine(buffer);
    }

    if (stderr) {
      console.error('Swift stderr:', stderr);
    }

    if (exitCode !== 0) {
      throw new Error(`Swift process exited with code ${exitCode}`);
    }
  } finally {
    // Stop generating if the consumer left the loop early
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
  }
}
