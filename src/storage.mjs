import os from 'node:os';
import path from 'node:path';

export const dataRoot = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'), 'HookAI');
export const defaultStorage = path.join(dataRoot, 'sessions');

export const projectStorage = path.join(dataRoot, 'projects');
