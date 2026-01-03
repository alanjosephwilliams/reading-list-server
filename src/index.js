/**
 * Poke Reading List MCP Server - Cloudflare Workers Edition
 *
 * A minimal reading list backend for Poke (iMessage AI assistant).
 * Uses Cloudflare KV for persistence.
 */

// KV keys
const READING_LIST_KEY = 'reading_list';
const ARCHIVE_KEY = 'archive';

// === Storage Helpers ===

async function loadItems(env, key) {
  const data = await env.READING_LIST_KV.get(key, 'json');
  return data || [];
}

async function saveItems(env, key, items) {
  await env.READING_LIST_KV.put(key, JSON.stringify(items));
}

function generateId() {
  return crypto.randomUUID().slice(0, 8);
}

function nowISO() {
  return new Date().toISOString();
}

// === MCP Tool Implementations ===

const tools = {
  list_reading_list: {
    description: 'List all unread items in the reading list. Returns a list of items with id, url, title (if provided), and created_at fields.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: []
    },
    handler: async (env, params) => {
      return await loadItems(env, READING_LIST_KEY);
    }
  },

  add_to_reading_list: {
    description: 'Add a new URL to the reading list.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The URL to add to the reading list' },
        title: { type: 'string', description: 'Optional title/description for the item' }
      },
      required: ['url']
    },
    handler: async (env, { url, title }) => {
      const items = await loadItems(env, READING_LIST_KEY);
      const newItem = {
        id: generateId(),
        url: url.trim(),
        created_at: nowISO()
      };
      if (title) {
        newItem.title = title.trim();
      }
      items.push(newItem);
      await saveItems(env, READING_LIST_KEY, items);
      return newItem;
    }
  },

  mark_as_read: {
    description: 'Mark an item as read and move it to the archive.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The ID of the item to mark as read' }
      },
      required: ['id']
    },
    handler: async (env, { id }) => {
      const items = await loadItems(env, READING_LIST_KEY);
      const archive = await loadItems(env, ARCHIVE_KEY);

      const index = items.findIndex(item => item.id === id);
      if (index === -1) {
        return { error: `Item with id '${id}' not found in reading list` };
      }

      const [item] = items.splice(index, 1);
      item.read_at = nowISO();
      archive.push(item);

      await saveItems(env, READING_LIST_KEY, items);
      await saveItems(env, ARCHIVE_KEY, archive);

      return item;
    }
  },

  delete_item: {
    description: 'Permanently delete an item (from either reading list or archive).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The ID of the item to delete' }
      },
      required: ['id']
    },
    handler: async (env, { id }) => {
      // Try reading list
      let items = await loadItems(env, READING_LIST_KEY);
      let index = items.findIndex(item => item.id === id);
      if (index !== -1) {
        const [deleted] = items.splice(index, 1);
        await saveItems(env, READING_LIST_KEY, items);
        return { deleted, from: 'reading_list' };
      }

      // Try archive
      let archive = await loadItems(env, ARCHIVE_KEY);
      index = archive.findIndex(item => item.id === id);
      if (index !== -1) {
        const [deleted] = archive.splice(index, 1);
        await saveItems(env, ARCHIVE_KEY, archive);
        return { deleted, from: 'archive' };
      }

      return { error: `Item with id '${id}' not found` };
    }
  },

  update_item: {
    description: 'Update the URL or title of an existing item in the reading list.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The ID of the item to update' },
        url: { type: 'string', description: 'The new URL (optional)' },
        title: { type: 'string', description: 'The new title (optional)' }
      },
      required: ['id']
    },
    handler: async (env, { id, url, title }) => {
      const items = await loadItems(env, READING_LIST_KEY);
      const item = items.find(item => item.id === id);

      if (!item) {
        return { error: `Item with id '${id}' not found in reading list` };
      }

      if (url) {
        item.url = url.trim();
      }
      if (title !== undefined) {
        if (title) {
          item.title = title.trim();
        } else {
          delete item.title;
        }
      }
      item.updated_at = nowISO();
      await saveItems(env, READING_LIST_KEY, items);

      return item;
    }
  },

  list_archive: {
    description: 'List all archived (read) items.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: []
    },
    handler: async (env, params) => {
      return await loadItems(env, ARCHIVE_KEY);
    }
  },

  search_reading_list: {
    description: 'Search for items containing the query text (case-insensitive). Searches both URL and title in reading list and archive.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text to search for' }
      },
      required: ['query']
    },
    handler: async (env, { query }) => {
      const queryLower = query.toLowerCase();
      const results = [];

      const items = await loadItems(env, READING_LIST_KEY);
      for (const item of items) {
        const urlMatch = item.url.toLowerCase().includes(queryLower);
        const titleMatch = item.title && item.title.toLowerCase().includes(queryLower);
        if (urlMatch || titleMatch) {
          results.push({ ...item, status: 'unread' });
        }
      }

      const archive = await loadItems(env, ARCHIVE_KEY);
      for (const item of archive) {
        const urlMatch = item.url.toLowerCase().includes(queryLower);
        const titleMatch = item.title && item.title.toLowerCase().includes(queryLower);
        if (urlMatch || titleMatch) {
          results.push({ ...item, status: 'read' });
        }
      }

      return results;
    }
  }
};

// === MCP Protocol Handling ===

function buildToolsList() {
  return Object.entries(tools).map(([name, tool]) => ({
    name,
    description: tool.description,
    inputSchema: tool.inputSchema
  }));
}

async function handleMCPRequest(env, request) {
  const body = await request.json();
  const { method, params, id } = body;

  // JSON-RPC response helper
  const respond = (result) => ({
    jsonrpc: '2.0',
    id,
    result
  });

  const respondError = (code, message) => ({
    jsonrpc: '2.0',
    id,
    error: { code, message }
  });

  switch (method) {
    case 'initialize':
      return respond({
        protocolVersion: '2024-11-05',
        capabilities: {
          tools: {}
        },
        serverInfo: {
          name: 'poke-reading-list',
          version: '1.0.0'
        }
      });

    case 'notifications/initialized':
      // Client acknowledgment, no response needed
      return null;

    case 'tools/list':
      return respond({
        tools: buildToolsList()
      });

    case 'tools/call':
      const { name, arguments: args } = params;
      const tool = tools[name];

      if (!tool) {
        return respondError(-32601, `Unknown tool: ${name}`);
      }

      try {
        const result = await tool.handler(env, args || {});
        return respond({
          content: [{
            type: 'text',
            text: JSON.stringify(result, null, 2)
          }]
        });
      } catch (err) {
        return respondError(-32000, err.message);
      }

    default:
      return respondError(-32601, `Method not found: ${method}`);
  }
}

// === HTTP Handler ===

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Health check
    if (url.pathname === '/health') {
      return new Response(JSON.stringify({ status: 'ok', service: 'poke-reading-list-mcp' }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // MCP endpoint
    if (url.pathname === '/mcp') {
      // Handle CORS preflight
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization, Accept, Mcp-Session-Id'
          }
        });
      }

      // Handle GET for SSE stream (required by Streamable HTTP spec)
      if (request.method === 'GET') {
        const { readable, writable } = new TransformStream();
        const writer = writable.getWriter();
        const encoder = new TextEncoder();

        // Send initial comment to establish connection
        writer.write(encoder.encode(': connected\n\n'));

        return new Response(readable, {
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'Access-Control-Allow-Origin': '*'
          }
        });
      }

      if (request.method !== 'POST') {
        return new Response('Method not allowed', { status: 405 });
      }

      try {
        const result = await handleMCPRequest(env, request);

        // Some MCP methods (like notifications) don't need a response
        if (result === null) {
          return new Response(null, { status: 204 });
        }

        return new Response(JSON.stringify(result), {
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*'
          }
        });
      } catch (err) {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32700, message: 'Parse error' }
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    }

    // Root - simple info
    if (url.pathname === '/') {
      return new Response(JSON.stringify({
        name: 'poke-reading-list-mcp',
        description: 'Reading list MCP server for Poke',
        endpoint: '/mcp'
      }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    return new Response('Not found', { status: 404 });
  }
};
