import { createContext, useReducer } from 'react';
import type { ReactNode } from 'react';
import type { RepoInfo, FileStock, ParseProgress, CommitDiff } from '../lib/types';
import { applyCommitsToStocks } from '../../shared/stock-builder.js';

// 应用状态
interface AppState {
  repos: Record<string, RepoInfo>;
  activeRepoId: string | null;
  wsConnected: boolean;
  /** 全局错误提示（无 repoId 的 WebSocket/网络错误等） */
  globalError: string | null;
}

// 应用操作
type AppAction =
  | { type: 'ADD_REPO'; repo: RepoInfo }
  | { type: 'REMOVE_REPO'; repoId: string }
  | { type: 'SET_ACTIVE_REPO'; repoId: string }
  | { type: 'UPDATE_REPO_PROGRESS'; repoId: string; progress: ParseProgress }
  | { type: 'UPDATE_REPO_STOCKS'; repoId: string; stocks: FileStock[] }
  | { type: 'APPEND_REPO_COMMITS'; repoId: string; commits: CommitDiff[]; baselineLines?: Record<string, number> }
  | { type: 'SET_REPO_STATUS'; repoId: string; status: RepoInfo['status']; error?: string }
  | { type: 'SET_WS_CONNECTED'; connected: boolean }
  | { type: 'SET_GLOBAL_ERROR'; error: string | null };

// 初始状态
const initialState: AppState = {
  repos: {},
  activeRepoId: null,
  wsConnected: false,
  globalError: null,
};

// Reducer
function appReducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'ADD_REPO': {
      return { ...state, repos: { ...state.repos, [action.repo.id]: action.repo }, activeRepoId: action.repo.id };
    }
    case 'REMOVE_REPO': {
      const newRepos = { ...state.repos };
      delete newRepos[action.repoId];
      const remainingIds = Object.keys(newRepos);
      const newActiveId = state.activeRepoId === action.repoId
        ? (remainingIds[0] || null)
        : state.activeRepoId;
      return { ...state, repos: newRepos, activeRepoId: newActiveId };
    }
    case 'SET_ACTIVE_REPO': {
      return { ...state, activeRepoId: action.repoId };
    }
    case 'UPDATE_REPO_PROGRESS': {
      const repo = state.repos[action.repoId];
      if (!repo) return state;
      return { ...state, repos: { ...state.repos, [action.repoId]: { ...repo, progress: action.progress } } };
    }
    case 'UPDATE_REPO_STOCKS': {
      const repo = state.repos[action.repoId];
      if (!repo) return state;
      return { ...state, repos: { ...state.repos, [action.repoId]: { ...repo, stocks: action.stocks } } };
    }
    case 'APPEND_REPO_COMMITS': {
      const repo = state.repos[action.repoId];
      if (!repo) return state;

      const updatedStocks = applyCommitsToStocks(
        repo.stocks,
        action.commits,
        action.repoId,
        action.baselineLines,
      );

      return { ...state, repos: { ...state.repos, [action.repoId]: { ...repo, stocks: updatedStocks } } };
    }
    case 'SET_REPO_STATUS': {
      const repo = state.repos[action.repoId];
      if (!repo) return state;
      return { ...state, repos: { ...state.repos, [action.repoId]: { ...repo, status: action.status, error: action.error } } };
    }
    case 'SET_WS_CONNECTED': {
      return { ...state, wsConnected: action.connected };
    }
    case 'SET_GLOBAL_ERROR': {
      return { ...state, globalError: action.error };
    }
    default:
      return state;
  }
}

// Context 类型
interface AppContextType {
  state: AppState;
  dispatch: React.Dispatch<AppAction>;
}

// 创建 Context
const AppContext = createContext<AppContextType | undefined>(undefined);

// Provider 组件
export function AppProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(appReducer, initialState);

  return (
    <AppContext.Provider value={{ state, dispatch }}>
      {children}
    </AppContext.Provider>
  );
}

// 导出 Context 供 hooks 使用
export { AppContext };
export type { AppState, AppAction };
