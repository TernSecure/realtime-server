import type { Redis } from 'ioredis';
import { CLIENT_ADDITIONAL_DATA_PREFIX } from '../types';
import { scopeOf } from '../scope';
import type { ChatScope } from './chatStore';

export interface Profile {
  name?: string;
  avatar?: string;
}

/** The latest profiles the app sent with POST /v1/tokens. */
export const readProfiles = async (redis: Redis, scope: ChatScope, userIds: string[]): Promise<Map<string, Profile>> => {
  const profiles = new Map<string, Profile>();
  if (!userIds.length) return profiles;
  try {
    const stored = await redis.mget(userIds.map((id) => `${scopeOf(scope)}:${CLIENT_ADDITIONAL_DATA_PREFIX}${id}`));
    stored.forEach((json, index) => {
      if (!json) return;
      const { name, avatar } = JSON.parse(json);
      profiles.set(userIds[index], { name, avatar });
    });
  } catch (error) {
    // Rooms without names are better than no rooms.
    console.error('Reading profiles failed:', (error as Error).name);
  }
  return profiles;
};
