import { FormEvent, useEffect, useMemo, useState } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import {
  createAdminUser,
  deleteAdminUser,
  getSamlStatus,
  listAdminUserProfiles,
  resetAdminUserPassword,
  unlinkAdminUserMicrosoft,
  updateAdminUser,
  updateMyPassword,
  updateMyProfile,
} from '@/services/apiClient';
import { SYSTEM_OPTIONS, type AppRole, type SystemKey, type UserProfile } from '@/types/auth';

interface UserFormState {
  email: string;
  fullName: string;
  password: string;
  role: AppRole;
  microsoftOnly: boolean;
  systems: SystemKey[];
}

const ALL_SYSTEMS = SYSTEM_OPTIONS.map((option) => option.key);

function systemsLabel(user: UserProfile) {
  if (user.role === 'admin') return 'Todos';
  const systems = user.systems ?? ALL_SYSTEMS;
  if (!systems.length) return 'Nenhum';
  return SYSTEM_OPTIONS.filter((option) => systems.includes(option.key))
    .map((option) => option.label)
    .join(', ');
}

const emptyUserForm: UserFormState = {
  email: '',
  fullName: '',
  password: '',
  role: 'user',
  microsoftOnly: false,
  systems: [],
};

export function UserSettingsPage() {
  const { accessToken, profile, setProfile } = useAuth();
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [userForm, setUserForm] = useState<UserFormState>(emptyUserForm);
  const [personalName, setPersonalName] = useState(profile?.full_name ?? '');
  const [currentPassword, setCurrentPassword] = useState('');
  const [personalPassword, setPersonalPassword] = useState('');
  const [resetPassword, setResetPassword] = useState('');
  const [resetRequireChange, setResetRequireChange] = useState(true);
  const [status, setStatus] = useState<'idle' | 'loading' | 'saving' | 'error'>('idle');
  const [message, setMessage] = useState('');
  const [samlEnabled, setSamlEnabled] = useState(false);

  const selectedUser = useMemo(() => users.find((user) => user.id === selectedUserId) ?? null, [selectedUserId, users]);

  async function loadUsers() {
    if (!accessToken || profile?.role !== 'admin') {
      return;
    }

    setStatus('loading');
    setMessage('');

    try {
      setUsers(await listAdminUserProfiles(accessToken));
      setStatus('idle');
    } catch {
      setMessage('Não foi possível carregar usuários.');
      setStatus('error');
    }
  }

  function startCreateUser() {
    setSelectedUserId(null);
    setUserForm(emptyUserForm);
    setResetPassword('');
    setResetRequireChange(true);
    setMessage('');
  }

  function startEditUser(user: UserProfile) {
    setSelectedUserId(user.id);
    setResetPassword('');
    setResetRequireChange(true);
    setUserForm({
      email: user.email,
      fullName: user.full_name ?? '',
      password: '',
      role: user.role,
      microsoftOnly: false,
      systems: user.systems ?? ALL_SYSTEMS,
    });
    setMessage('');
  }

  async function handleUserSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!accessToken) {
      return;
    }

    if (userForm.role === 'user' && userForm.systems.length === 0) {
      setStatus('error');
      setMessage('Selecione pelo menos um painel para o usuário padrão.');
      return;
    }

    setStatus('saving');
    setMessage('');

    try {
      const savedUser = selectedUser
        ? await updateAdminUser(accessToken, {
            fullName: userForm.fullName,
            id: selectedUser.id,
            role: userForm.role,
            systems: userForm.systems,
          })
        : await createAdminUser(accessToken, {
            ...userForm,
            microsoftOnly: samlEnabled && userForm.microsoftOnly,
          });

      setUsers((currentUsers) => {
        const exists = currentUsers.some((user) => user.id === savedUser.id);
        const nextUsers = exists
          ? currentUsers.map((user) =>
              user.id === savedUser.id ? { ...savedUser, microsoft_linked: user.microsoft_linked } : user,
            )
          : [...currentUsers, savedUser];

        return nextUsers.sort((a, b) => a.email.localeCompare(b.email));
      });
      setSelectedUserId(savedUser.id);
      setUserForm({
        email: savedUser.email,
        fullName: savedUser.full_name ?? '',
        password: '',
        role: savedUser.role,
        microsoftOnly: false,
        systems: savedUser.systems ?? ALL_SYSTEMS,
      });
      setStatus('idle');
      setMessage(
        !selectedUser && samlEnabled
          ? 'Usuário salvo. Ele já pode usar "Entrar com Microsoft" com este e-mail corporativo; o vínculo é feito no primeiro acesso.'
          : 'Usuário salvo.',
      );
    } catch (error) {
      setStatus('error');
      setMessage(
        error instanceof Error && error.message
          ? `Não foi possível salvar o usuário: ${error.message}`
          : 'Não foi possível salvar o usuário.',
      );
    }
  }

  async function handleResetPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!accessToken || !selectedUser || selectedUser.id === profile?.id) {
      return;
    }

    if (
      !window.confirm(`Redefinir a senha de ${selectedUser.email}? As sessões abertas desse usuário serão encerradas.`)
    ) {
      return;
    }

    setStatus('saving');
    setMessage('');

    try {
      await resetAdminUserPassword(accessToken, selectedUser.id, resetPassword, resetRequireChange);
      setResetPassword('');
      setStatus('idle');
      setMessage(
        `Senha de ${selectedUser.email} redefinida. Informe a nova senha ao usuário por um canal seguro.` +
          (resetRequireChange ? ' O usuário deverá trocá-la no próximo acesso.' : ''),
      );
    } catch (error) {
      setStatus('error');
      setMessage(
        error instanceof Error && error.message
          ? `Não foi possível redefinir a senha: ${error.message}`
          : 'Não foi possível redefinir a senha.',
      );
    }
  }

  async function handleDeleteUser(user: UserProfile) {
    if (!accessToken || user.id === profile?.id) {
      return;
    }

    const confirmed = window.confirm(`Excluir o usuário ${user.email}?`);

    if (!confirmed) {
      return;
    }

    setStatus('saving');
    setMessage('');

    try {
      await deleteAdminUser(accessToken, user.id);
      setUsers((currentUsers) => currentUsers.filter((currentUser) => currentUser.id !== user.id));

      if (selectedUserId === user.id) {
        startCreateUser();
      }

      setStatus('idle');
      setMessage('Usuário excluído.');
    } catch (error) {
      setStatus('error');
      setMessage(
        error instanceof Error && error.message
          ? `Não foi possível excluir o usuário: ${error.message}`
          : 'Não foi possível excluir o usuário.',
      );
    }
  }

  async function handleUnlinkMicrosoft(user: UserProfile) {
    if (!accessToken) {
      return;
    }

    const confirmed = window.confirm(
      `Desvincular a conta Microsoft de ${user.email}? No próximo login Microsoft, o vínculo será refeito pelo e-mail.`,
    );

    if (!confirmed) {
      return;
    }

    setStatus('saving');
    setMessage('');

    try {
      await unlinkAdminUserMicrosoft(accessToken, user.id);
      setUsers((currentUsers) =>
        currentUsers.map((currentUser) =>
          currentUser.id === user.id ? { ...currentUser, microsoft_linked: false } : currentUser,
        ),
      );
      setStatus('idle');
      setMessage('Conta Microsoft desvinculada.');
    } catch (error) {
      setStatus('error');
      setMessage(
        error instanceof Error && error.message
          ? `Não foi possível desvincular: ${error.message}`
          : 'Não foi possível desvincular.',
      );
    }
  }

  async function handlePersonalSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!accessToken || !profile) {
      return;
    }

    setStatus('saving');
    setMessage('');

    try {
      const normalizedPersonalName = personalName.trim();
      let updatedProfile = profile;

      if (normalizedPersonalName !== (profile.full_name ?? '')) {
        updatedProfile = await updateMyProfile(accessToken, normalizedPersonalName);
      }

      const changingPassword = Boolean(personalPassword.trim());
      if (changingPassword) {
        await updateMyPassword(accessToken, currentPassword, personalPassword);
        setCurrentPassword('');
        setPersonalPassword('');
      }

      setProfile(updatedProfile);
      setStatus('idle');
      setMessage(
        changingPassword
          ? 'Dados pessoais atualizados. Por segurança, as suas outras sessões foram encerradas.'
          : 'Dados pessoais atualizados.',
      );
    } catch (error) {
      setStatus('error');
      setMessage(
        error instanceof Error && error.message
          ? `Não foi possível atualizar seus dados: ${error.message}`
          : 'Não foi possível atualizar seus dados.',
      );
    }
  }

  useEffect(() => {
    setPersonalName(profile?.full_name ?? '');
  }, [profile?.full_name]);

  useEffect(() => {
    if (profile?.role !== 'admin') return;
    let active = true;
    void getSamlStatus().then((enabled) => {
      if (active) setSamlEnabled(enabled);
    });
    return () => {
      active = false;
    };
  }, [profile?.role]);

  useEffect(() => {
    void loadUsers();
    // `loadUsers` depende só de accessToken e profile.role, já listados.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accessToken, profile?.role]);

  return (
    <div className="mt-6 space-y-6">
      <section className="rounded-[24px] border border-brand-100 bg-white p-5 shadow-soft">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-brand-700">Minha conta</p>
          <h2 className="mt-2 text-lg font-semibold text-surface-900">Dados pessoais</h2>
        </div>

        <form className="mt-5 grid gap-4 md:grid-cols-2" onSubmit={handlePersonalSubmit}>
          <label className="block">
            <span className="text-sm font-medium text-surface-700">Email</span>
            <input
              type="email"
              value={profile?.email ?? ''}
              disabled
              className="mt-2 w-full rounded-2xl border border-brand-100 bg-surface-50 px-4 py-3 text-sm text-surface-500 outline-none"
            />
          </label>

          <label className="block">
            <span className="text-sm font-medium text-surface-700">Nome</span>
            <input
              type="text"
              value={personalName}
              onChange={(event) => setPersonalName(event.target.value)}
              className="mt-2 w-full rounded-2xl border border-brand-100 px-4 py-3 text-sm outline-none transition focus:border-brand-400 focus:ring-2 focus:ring-brand-100"
            />
          </label>

          <label className="block">
            <span className="text-sm font-medium text-surface-700">Senha atual</span>
            <input
              type="password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              required={Boolean(personalPassword)}
              autoComplete="current-password"
              className="mt-2 w-full rounded-2xl border border-brand-100 px-4 py-3 text-sm outline-none transition focus:border-brand-400 focus:ring-2 focus:ring-brand-100"
            />
          </label>

          <label className="block">
            <span className="text-sm font-medium text-surface-700">Nova senha</span>
            <input
              type="password"
              value={personalPassword}
              onChange={(event) => setPersonalPassword(event.target.value)}
              minLength={12}
              maxLength={72}
              autoComplete="new-password"
              className="mt-2 w-full rounded-2xl border border-brand-100 px-4 py-3 text-sm outline-none transition focus:border-brand-400 focus:ring-2 focus:ring-brand-100"
            />
            <span className="mt-1 block text-xs text-surface-500">
              Mínimo de 12 caracteres. Preencha só se quiser trocar a senha.
            </span>
          </label>

          <div className="md:col-span-2">
            <button
              type="submit"
              disabled={status === 'saving'}
              className="inline-flex items-center justify-center rounded-2xl bg-brand-700 px-4 py-3 text-sm font-semibold text-white shadow-soft transition hover:bg-brand-800 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {status === 'saving' ? 'Salvando...' : 'Salvar meus dados'}
            </button>
          </div>
        </form>
      </section>

      {profile?.role === 'admin' ? (
        <section className="rounded-[24px] border border-brand-100 bg-white p-5 shadow-soft">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="text-xs font-semibold uppercase tracking-[0.2em] text-brand-700">Configurações</p>
              <h2 className="mt-2 text-lg font-semibold text-surface-900">Usuários e permissões</h2>
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={startCreateUser}
                className="inline-flex items-center justify-center rounded-2xl bg-brand-700 px-4 py-3 text-sm font-semibold text-white shadow-soft transition hover:bg-brand-800"
              >
                Novo usuário
              </button>
              <button
                type="button"
                onClick={() => void loadUsers()}
                disabled={status === 'loading' || status === 'saving'}
                className="inline-flex items-center justify-center rounded-2xl border border-brand-100 bg-brand-50 px-4 py-3 text-sm font-semibold text-brand-700 transition hover:bg-brand-100 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {status === 'loading' ? 'Atualizando...' : 'Atualizar'}
              </button>
            </div>
          </div>

          {message ? (
            <p
              className={`mt-4 rounded-2xl border px-4 py-3 text-sm ${
                status === 'error'
                  ? 'border-red-100 bg-red-50 text-red-700'
                  : 'border-brand-100 bg-brand-50 text-brand-700'
              }`}
            >
              {message}
            </p>
          ) : null}

          <form
            className="mt-5 grid gap-4 rounded-2xl border border-brand-100 bg-brand-50/60 p-4 md:grid-cols-4"
            onSubmit={handleUserSubmit}
          >
            <label className="block">
              <span className="text-sm font-medium text-surface-700">Email</span>
              <input
                type="email"
                value={userForm.email}
                onChange={(event) => setUserForm({ ...userForm, email: event.target.value })}
                disabled={Boolean(selectedUser)}
                required
                className="mt-2 w-full rounded-2xl border border-brand-100 bg-white px-4 py-3 text-sm outline-none transition focus:border-brand-400 focus:ring-2 focus:ring-brand-100 disabled:bg-surface-50 disabled:text-surface-500"
              />
            </label>

            <label className="block">
              <span className="text-sm font-medium text-surface-700">Nome</span>
              <input
                type="text"
                value={userForm.fullName}
                onChange={(event) => setUserForm({ ...userForm, fullName: event.target.value })}
                className="mt-2 w-full rounded-2xl border border-brand-100 bg-white px-4 py-3 text-sm outline-none transition focus:border-brand-400 focus:ring-2 focus:ring-brand-100"
              />
            </label>

            <label className="block">
              <span className="text-sm font-medium text-surface-700">Senha inicial</span>
              <input
                type="password"
                value={userForm.password}
                onChange={(event) => setUserForm({ ...userForm, password: event.target.value })}
                required={!selectedUser && !userForm.microsoftOnly}
                disabled={Boolean(selectedUser) || userForm.microsoftOnly}
                placeholder={userForm.microsoftOnly ? 'Não necessária' : undefined}
                minLength={12}
                className="mt-2 w-full rounded-2xl border border-brand-100 bg-white px-4 py-3 text-sm outline-none transition focus:border-brand-400 focus:ring-2 focus:ring-brand-100 disabled:bg-surface-50 disabled:text-surface-500"
              />
            </label>

            <label className="block">
              <span className="text-sm font-medium text-surface-700">Permissão</span>
              <select
                value={userForm.role}
                onChange={(event) => setUserForm({ ...userForm, role: event.target.value as AppRole })}
                disabled={selectedUser?.id === profile.id}
                className="mt-2 w-full rounded-2xl border border-brand-100 bg-white px-4 py-3 text-sm outline-none transition focus:border-brand-400 focus:ring-2 focus:ring-brand-100 disabled:bg-surface-50 disabled:text-surface-500"
              >
                <option value="user">Usuário padrão</option>
                <option value="admin">Administrador</option>
              </select>
            </label>

            <fieldset className="md:col-span-4">
              <legend className="text-sm font-medium text-surface-700">Painéis liberados</legend>
              <div className="mt-2 flex flex-wrap gap-x-6 gap-y-2">
                {SYSTEM_OPTIONS.map((option) => (
                  <label key={option.key} className="inline-flex items-center gap-2 text-sm text-surface-700">
                    <input
                      type="checkbox"
                      checked={userForm.role === 'admin' || userForm.systems.includes(option.key)}
                      disabled={userForm.role === 'admin'}
                      onChange={(event) =>
                        setUserForm({
                          ...userForm,
                          systems: event.target.checked
                            ? ALL_SYSTEMS.filter((key) => key === option.key || userForm.systems.includes(key))
                            : userForm.systems.filter((key) => key !== option.key),
                        })
                      }
                      className="h-4 w-4 rounded border-brand-200 text-brand-700 focus:ring-brand-100 disabled:opacity-60"
                    />
                    {option.label}
                  </label>
                ))}
              </div>
              <p className="mt-1 text-xs text-surface-500">
                {userForm.role === 'admin'
                  ? 'Administradores veem todos os painéis.'
                  : 'O usuário padrão só vê os painéis marcados.'}
              </p>
            </fieldset>

            {samlEnabled && !selectedUser ? (
              <div className="md:col-span-4">
                <label className="inline-flex items-center gap-2 text-sm text-surface-700">
                  <input
                    type="checkbox"
                    checked={userForm.microsoftOnly}
                    onChange={(event) =>
                      setUserForm({ ...userForm, microsoftOnly: event.target.checked, password: '' })
                    }
                    className="h-4 w-4 rounded border-brand-200 text-brand-700 focus:ring-brand-100"
                  />
                  Acesso somente pela conta Microsoft (sem senha local)
                </label>
                <p className="mt-1 text-xs text-surface-500">
                  Para o login Microsoft, use o e-mail corporativo do usuário (o mesmo com que ele entra na Microsoft).
                  O vínculo é feito automaticamente no primeiro acesso.
                </p>
              </div>
            ) : null}

            <div className="flex flex-wrap gap-2 md:col-span-4">
              <button
                type="submit"
                disabled={status === 'saving'}
                className="inline-flex items-center justify-center rounded-2xl bg-brand-700 px-4 py-3 text-sm font-semibold text-white shadow-soft transition hover:bg-brand-800 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {status === 'saving' ? 'Salvando...' : selectedUser ? 'Salvar usuário' : 'Criar usuário'}
              </button>
              {selectedUser ? (
                <button
                  type="button"
                  onClick={startCreateUser}
                  className="inline-flex items-center justify-center rounded-2xl border border-brand-100 bg-white px-4 py-3 text-sm font-semibold text-brand-700 transition hover:bg-brand-50"
                >
                  Cancelar edição
                </button>
              ) : null}
            </div>
          </form>

          {selectedUser && selectedUser.id !== profile.id ? (
            <form
              className="mt-4 grid gap-4 rounded-2xl border border-amber-100 bg-amber-50/60 p-4 md:grid-cols-4"
              onSubmit={handleResetPassword}
            >
              <label className="block md:col-span-2">
                <span className="text-sm font-medium text-surface-700">Redefinir senha de {selectedUser.email}</span>
                <input
                  type="password"
                  value={resetPassword}
                  onChange={(event) => setResetPassword(event.target.value)}
                  required
                  minLength={12}
                  maxLength={72}
                  autoComplete="new-password"
                  className="mt-2 w-full rounded-2xl border border-brand-100 bg-white px-4 py-3 text-sm outline-none transition focus:border-brand-400 focus:ring-2 focus:ring-brand-100"
                />
                <span className="mt-1 block text-xs text-surface-500">
                  Mínimo de 12 caracteres. As sessões abertas do usuário serão encerradas.
                </span>
              </label>
              <div className="flex flex-col items-start gap-3 md:col-span-2 md:pt-7">
                <label className="inline-flex items-center gap-2 text-sm text-surface-700">
                  <input
                    type="checkbox"
                    checked={resetRequireChange}
                    onChange={(event) => setResetRequireChange(event.target.checked)}
                    className="h-4 w-4 rounded border-brand-200 text-brand-700 focus:ring-brand-100"
                  />
                  Exigir troca de senha no próximo acesso
                </label>
                <button
                  type="submit"
                  disabled={status === 'saving'}
                  className="inline-flex items-center justify-center rounded-2xl border border-amber-200 bg-white px-4 py-3 text-sm font-semibold text-amber-800 transition hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {status === 'saving' ? 'Salvando...' : 'Redefinir senha'}
                </button>
              </div>
            </form>
          ) : null}

          <div className="mt-5 overflow-hidden rounded-2xl border border-brand-100">
            <table className="min-w-full divide-y divide-brand-100 text-left text-sm">
              <thead className="bg-brand-50 text-xs uppercase tracking-[0.14em] text-brand-700">
                <tr>
                  <th className="px-4 py-3 font-semibold">Email</th>
                  <th className="px-4 py-3 font-semibold">Nome</th>
                  <th className="px-4 py-3 font-semibold">Permissão</th>
                  <th className="px-4 py-3 font-semibold">Painéis</th>
                  {samlEnabled ? <th className="px-4 py-3 font-semibold">Microsoft</th> : null}
                  <th className="px-4 py-3 font-semibold">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-brand-100 bg-white text-surface-700">
                {users.map((user) => (
                  <tr key={user.id}>
                    <td className="px-4 py-3">{user.email}</td>
                    <td className="px-4 py-3">{user.full_name || '-'}</td>
                    <td className="px-4 py-3">{user.role === 'admin' ? 'Administrador' : 'Usuário padrão'}</td>
                    <td className="px-4 py-3">{systemsLabel(user)}</td>
                    {samlEnabled ? (
                      <td className="px-4 py-3">
                        {user.microsoft_linked ? (
                          <span className="inline-flex items-center gap-2">
                            <span className="rounded-full bg-emerald-50 px-2 py-1 text-xs font-semibold text-emerald-700">
                              Vinculado
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleUnlinkMicrosoft(user)}
                              disabled={status === 'saving'}
                              className="text-xs font-semibold text-surface-500 underline hover:text-red-700 disabled:opacity-50"
                            >
                              Desvincular
                            </button>
                          </span>
                        ) : (
                          <span className="text-xs text-surface-500">Aguardando 1º acesso</span>
                        )}
                      </td>
                    ) : null}
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => startEditUser(user)}
                          className="rounded-xl border border-brand-100 bg-brand-50 px-3 py-2 text-xs font-semibold text-brand-700 transition hover:bg-brand-100"
                        >
                          Editar
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteUser(user)}
                          disabled={user.id === profile.id}
                          className="rounded-xl border border-red-100 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700 transition hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          Excluir
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </div>
  );
}
