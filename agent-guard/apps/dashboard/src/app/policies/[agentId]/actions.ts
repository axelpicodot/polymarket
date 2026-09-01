'use server';

import { revalidatePath } from 'next/cache';
import { GuardApiError, api } from '@/lib/api';

export interface PublishState {
  error: string | null;
  version: number | null;
}

/**
 * Publishing goes through the API, which validates the YAML with the same Zod
 * schema the engine uses. A policy the editor accepted but the guard would
 * reject is a policy that must never reach the database.
 */
export async function publishPolicy(_prev: PublishState, formData: FormData): Promise<PublishState> {
  const agentId = String(formData.get('agent_id') ?? '');
  const yaml = String(formData.get('yaml') ?? '');

  try {
    const { version } = await api.publishPolicy(agentId, yaml);
    revalidatePath(`/policies/${agentId}`);
    revalidatePath('/policies');
    return { error: null, version };
  } catch (err) {
    if (err instanceof GuardApiError) {
      try {
        const body = JSON.parse(err.body) as { message?: string; detail?: unknown };
        return { error: body.message ?? err.message, version: null };
      } catch {
        return { error: err.message, version: null };
      }
    }
    return { error: (err as Error).message, version: null };
  }
}
