/**
 * Wraps a socket event handler so that an error in it, sync or async, is logged
 * and never stops the server. Use it for every socket.on().
 */
export const safeHandler = <Args extends any[]>(
  event: string,
  handler: (...args: Args) => void | Promise<void>
) => async (...args: Args): Promise<void> => {
  try {
    await handler(...args);
  } catch (error) {
    console.error(`Error in handler for ${event}:`, error);
  }
};
