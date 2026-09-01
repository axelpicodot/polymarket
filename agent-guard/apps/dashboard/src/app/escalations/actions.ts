'use server';

import { revalidatePath } from 'next/cache';
import { api } from '@/lib/api';

/**
 * Answering an escalation happens here, on the server, with the API key that
 * never leaves this process. The operator's identity is recorded with the
 * answer — an escalation nobody signs for is not an audit trail.
 */
export async function resolveEscalation(formData: FormData): Promise<void> {
  const id = String(formData.get('escalation_id') ?? '');
  const action = String(formData.get('action') ?? '');
  const resolvedBy = String(formData.get('resolved_by') ?? '').trim() || 'console';

  if (action !== 'approve' && action !== 'reject') throw new Error('action inconnue');
  await api.resolveEscalation(id, action, resolvedBy);

  revalidatePath('/escalations');
  revalidatePath('/');
}
