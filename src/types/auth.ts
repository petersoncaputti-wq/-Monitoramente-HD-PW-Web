export type AppRole = 'admin' | 'user';

/** Sistemas (painéis) que podem ser liberados por usuário. */
export type SystemKey = 'totvs' | 'projectwise' | 'kartado' | 'propeller';

export const SYSTEM_OPTIONS: { key: SystemKey; label: string }[] = [
  { key: 'totvs', label: 'MGI' },
  { key: 'projectwise', label: 'ProjectWise' },
  { key: 'kartado', label: 'Kartado' },
  { key: 'propeller', label: 'Propeller' },
];

export interface AuthUser {
  id: string;
  email: string;
}

export interface UserProfile {
  id: string;
  email: string;
  full_name: string | null;
  role: AppRole;
  /** Painéis que o usuário pode ver (administrador: todos). */
  systems?: SystemKey[];
  /** Senha redefinida pelo admin: o usuário precisa trocá-la antes de usar o painel. */
  must_change_password?: boolean;
  /** Lista de administração: já existe vínculo com uma conta Microsoft (Entra ID). */
  microsoft_linked?: boolean;
  created_at: string;
  updated_at: string;
}

export interface AuthSession {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  user: AuthUser;
}
