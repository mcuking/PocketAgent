export type ViewName = 'chat' | 'butler' | 'persona' | 'settings';

export interface Message {
  role: 'user' | 'assistant' | 'system';
  content: string;
  ts?: number;
  thinking?: string;
  streaming?: boolean;
}

export interface Thread {
  id: string;
  title: string;
  archived?: boolean;
}

export interface Approval {
  id: string;
  thread: string;
  task: string;
  tool: string;
  args: unknown;
  ts: number;
}

export interface Task {
  id: string;
  thread: string;
  goal: string;
  status: 'running' | 'blocked' | 'done' | 'failed';
  progress?: string;
}

export interface Memory {
  id: string;
  layer: 'persona' | 'episodic' | 'semantic';
  title?: string;
  content: string;
  ts: number;
  score?: number;
}

export interface ModelOption {
  value: string;
  label: string;
  hint?: string;
}
