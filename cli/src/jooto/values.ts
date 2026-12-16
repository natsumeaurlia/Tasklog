import * as v from 'valibot';

export const status = v.picklist(['to_do', 'in_progress', 'done', 'cancel', 'pending']);
export const orgRole = v.picklist(['administrator', 'account_administrator', 'staff', 'guest', 'viewer']);
export const boardRole = v.picklist(['owner', 'member', 'sub_member', 'non_member', 'viewer']);
