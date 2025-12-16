import { Server, Socket } from 'socket.io';
import type { Contact, SocketData } from '../../types';

const API_BASE_URL = process.env.API_BASE_URL || 'https://api-vogat.vercel.app/v1';
const CONTACT_ENDPOINT = '/contacts';

interface ContactListOptions {
    requestId?: string;
    limit?: number;
    offset?: number;
}

interface ContactListResponse {
    success: boolean;
    contacts?: Contact[];
    error?: string;
    requestId?: string;
}

/**
 * Fetch contacts from the API
 */
async function fetchContactsFromAPI(clientId: string, options?: ContactListOptions): Promise<ContactListResponse> {
    try {
        const url = new URL(`${API_BASE_URL}${CONTACT_ENDPOINT}`);
        url.searchParams.append('uid', clientId);

        if (options?.limit) {
            url.searchParams.append('limit', options.limit.toString());
        }

        if (options?.offset) {
            url.searchParams.append('offset', options.offset.toString());
        }

        console.log(`Fetching contacts from: ${url.toString()}`);

        const response = await fetch(url.toString(), {
            method: 'GET',
            headers: {
                'Content-Type': 'application/json',
            },
        });

        if (!response.ok) {
            throw new Error(`API request failed with status ${response.status}`);
        }

        const data = await response.json();

        // API responds with { success: true, contacts: [...] }
        if (data.success && Array.isArray(data.contacts)) {
            return {
                success: true,
                contacts: data.contacts,
                requestId: options?.requestId,
            };
        }

        // Handle error response from API
        if (data.success === false) {
            return {
                success: false,
                error: data.error || 'Failed to fetch contacts',
                requestId: options?.requestId,
            };
        }

        // Fallback for unexpected response format
        return {
            success: false,
            error: 'Unexpected API response format',
            requestId: options?.requestId,
        };
    } catch (error) {
        console.error('Error fetching contacts from API:', error);
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Failed to fetch contacts',
            requestId: options?.requestId,
        };
    }
}

/**
 * Contact handler for managing contact list requests
 */
export const handleContact = (
    io: Server,
    socket: Socket<any, any, any, SocketData>
) => {
    const { clientId, socketId } = socket.data;

    console.log(`Contact handler initialized for client: ${clientId}`);

    /**
     * Handle contact:list event
     * Client requests their contact list
     */
    socket.on('contact:list', async (
        rawData?: any,
        callback?: (response: ContactListResponse) => void
    ) => {
        try {
            // Handle both direct options and wrapped data (for encryption support)
            const options: ContactListOptions | undefined = rawData?.data ? rawData.data : rawData;

            console.log(`Contact list requested by ${clientId}`, options);

            // Fetch contacts from API
            const response = await fetchContactsFromAPI(clientId, options);

            console.log(`Contact list response for ${clientId}:`, {
                success: response.success,
                contactCount: response.contacts?.length || 0,
                error: response.error,
            });

            // Send response via callback if provided
            if (callback) {
                callback(response);
            }

            // Also emit the response event (for encrypted/binary protocol support)
            socket.emit('contact:list_response', response);

        } catch (error) {
            console.error('Error handling contact:list:', error);

            const errorResponse: ContactListResponse = {
                success: false,
                error: error instanceof Error ? error.message : 'Failed to fetch contacts',
                requestId: rawData?.requestId,
            };

            if (callback) {
                callback(errorResponse);
            }

            socket.emit('contact:list_response', errorResponse);
        }
    });

    /**
     * Cleanup function (for consistency with other handlers)
     */
    const cleanup = async () => {
        console.log(`Cleaning up contact handler for client: ${clientId}`);
    };

    return {
        cleanup,
    };
};