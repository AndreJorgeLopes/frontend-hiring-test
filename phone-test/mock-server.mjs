import http from 'node:http';
import { buildSchema, graphql, execute, subscribe } from 'graphql';
import { SubscriptionServer } from 'subscriptions-transport-ws';

const PORT = Number(process.env.PORT) || 4000;

const schema = buildSchema(`
  type UserType { id: String! username: String! }
  type Note { id: ID! content: String! }
  type Call {
    id: ID!
    direction: String!
    from: String!
    to: String!
    duration: Float!
    is_archived: Boolean!
    call_type: String!
    via: String!
    created_at: String!
    notes: [Note!]!
  }
  type PaginatedCalls { nodes: [Call!]! totalCount: Int! hasNextPage: Boolean! }
  type AuthResponseType { access_token: String! refresh_token: String! user: UserType! }
  input LoginInput { username: String! password: String! }
  input AddNoteInput { activityId: ID! content: String! }
  type Query {
    me: UserType!
    paginatedCalls(offset: Float!, limit: Float!): PaginatedCalls!
    call(id: ID!): Call
  }
  type Mutation {
    login(input: LoginInput!): AuthResponseType!
    refreshTokenV2: AuthResponseType!
    archiveCall(id: ID!): Call!
    addNote(input: AddNoteInput!): Call!
  }
  type Subscription { onUpdateCall: Call! }
`);

let USER = { id: '1', username: 'mock.agent' };

const CALL_TYPES = ['missed', 'answered', 'voicemail'];
const DIRECTIONS = ['inbound', 'outbound'];
const VIAS = ['+15551234567', '+15559876543', '+442071838750'];
const CALLS = Array.from({ length: 23 }, (_, i) => {
  const day = 1 + (i % 6);
  return {
    id: String(i + 1),
    direction: DIRECTIONS[i % 2],
    from: `+1555000${String(1000 + i)}`,
    to: `+1555111${String(2000 + i)}`,
    duration: (30 + i * 37) * 1000,
    is_archived: i % 5 === 0,
    call_type: CALL_TYPES[i % 3],
    via: VIAS[i % VIAS.length],
    created_at: `2025-12-0${day}T${String(8 + (i % 10)).padStart(2, '0')}:${String((i * 7) % 60).padStart(2, '0')}:00.000Z`,
    notes: i % 4 === 0 ? [{ id: `n${i}`, content: `Follow up on call ${i + 1}` }] : []
  };
});

function createPubSub() {
  const subscribers = new Set();
  return {
    publish(payload) {
      for (const push of subscribers) push(payload);
    },
    asyncIterator() {
      const queue = [];
      let resolver = null;
      let done = false;
      const push = value => {
        if (resolver) {
          resolver({ value, done: false });
          resolver = null;
        } else {
          queue.push(value);
        }
      };
      subscribers.add(push);
      return {
        next() {
          if (queue.length) return Promise.resolve({ value: queue.shift(), done: false });
          if (done) return Promise.resolve({ value: undefined, done: true });
          return new Promise(res => (resolver = res));
        },
        return() {
          done = true;
          subscribers.delete(push);
          return Promise.resolve({ value: undefined, done: true });
        },
        throw(err) {
          done = true;
          subscribers.delete(push);
          return Promise.reject(err);
        },
        [Symbol.asyncIterator]() {
          return this;
        }
      };
    }
  };
}
const pubsub = createPubSub();

function findCall(id) {
  const call = CALLS.find(c => c.id === String(id));
  if (!call) throw new Error(`Call ${id} not found`);
  return call;
}

const rootValue = {
  me: () => USER,
  paginatedCalls: ({ offset, limit }) => {
    const nodes = CALLS.slice(offset, offset + limit);
    return { nodes, totalCount: CALLS.length, hasNextPage: offset + limit < CALLS.length };
  },
  call: ({ id }) => CALLS.find(c => c.id === String(id)) ?? null,
  login: ({ input }) => {
    USER = { id: '1', username: input.username };
    return { access_token: 'mock-access-token', refresh_token: 'mock-refresh-token', user: USER };
  },
  refreshTokenV2: () => ({
    access_token: 'mock-access-token-' + Math.round(process.hrtime()[1]),
    refresh_token: 'mock-refresh-token',
    user: USER
  }),
  archiveCall: ({ id }) => {
    const call = findCall(id);
    call.is_archived = !call.is_archived;
    pubsub.publish({ onUpdateCall: call });
    return call;
  },
  addNote: ({ input }) => {
    const call = findCall(input.activityId);
    call.notes = [{ id: 'n' + call.notes.length + '-' + call.id, content: input.content }, ...call.notes];
    pubsub.publish({ onUpdateCall: call });
    return call;
  },
  onUpdateCall: () => pubsub.asyncIterator()
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type,authorization',
  'Access-Control-Allow-Methods': 'POST,OPTIONS'
};

const server = http.createServer((req, res) => {
  Object.entries(CORS).forEach(([k, v]) => res.setHeader(k, v));
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('mock graphql up — POST /graphql');
    return;
  }
  let body = '';
  req.on('data', chunk => (body += chunk));
  req.on('end', async () => {
    try {
      const { query, variables, operationName } = JSON.parse(body || '{}');
      const result = await graphql({
        schema,
        source: query,
        rootValue,
        variableValues: variables,
        operationName
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ errors: [{ message: String(err) }] }));
    }
  });
});

SubscriptionServer.create({ schema, execute, subscribe, rootValue }, { server, path: '/graphql' });

server.listen(PORT, () => {
  console.log(`Mock GraphQL:  http://localhost:${PORT}/graphql`);
  console.log(`Mock WS (subs): ws://localhost:${PORT}/graphql`);
  console.log(`Login accepts ANY username/password. ${CALLS.length} seeded calls.`);
});
