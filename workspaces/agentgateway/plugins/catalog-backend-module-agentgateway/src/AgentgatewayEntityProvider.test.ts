/*
 * Copyright 2026 The Backstage Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { SchedulerServiceTaskRunner } from '@backstage/backend-plugin-api';
import { mockServices } from '@backstage/backend-test-utils';
import { EntityProviderConnection } from '@backstage/plugin-catalog-node';
import { AgentgatewayEntityProvider } from './AgentgatewayEntityProvider';
import overview from './__fixtures__/overview.json';

describe('AgentgatewayEntityProvider', () => {
  const runner: SchedulerServiceTaskRunner = {
    run: async task => {
      await task.fn(new AbortController().signal);
    },
  };

  const setup = (response: () => Promise<Response>) => {
    const fetchMock = jest.fn(response);
    const logger = mockServices.logger.mock();
    const connection: jest.Mocked<EntityProviderConnection> = {
      applyMutation: jest.fn(),
      refresh: jest.fn(),
    };
    const provider = new AgentgatewayEntityProvider({
      auth: mockServices.auth(),
      discovery: mockServices.discovery(),
      logger,
      taskRunner: runner,
      options: { defaultOwner: 'unknown', lifecycle: 'production' },
      fetch: fetchMock as unknown as typeof fetch,
    });
    return { provider, connection, fetchMock, logger };
  };

  it('fetches the overview with service auth and applies a full mutation', async () => {
    const { provider, connection, fetchMock } = setup(
      async () => new Response(JSON.stringify(overview), { status: 200 }),
    );
    expect(provider.getProviderName()).toBe('agentgateway');
    await provider.connect(connection);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toMatch(/\/api\/agentgateway\/overview$/);
    expect((init.headers as Record<string, string>).Authorization).toMatch(
      /^Bearer mock-service-token/,
    );

    expect(connection.applyMutation).toHaveBeenCalledTimes(1);
    const mutation = connection.applyMutation.mock.calls[0][0];
    expect(mutation).toEqual({
      type: 'full',
      entities: Array(6).fill(
        expect.objectContaining({
          entity: expect.anything(),
          locationKey: 'agentgateway-provider',
        }),
      ),
    });
  });

  it('keeps existing entities when the agentgateway backend fails', async () => {
    const { provider, connection, logger } = setup(
      async () => new Response('boom', { status: 503 }),
    );
    await provider.connect(connection);
    expect(connection.applyMutation).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('keeping existing entities'),
    );
  });

  const cluster = (name: string, status: object = { reachable: true }) => ({
    name,
    ...status,
  });
  const gateway = (clusterName: string, name: string, owner = 'team-a') => ({
    ...overview.gateways[0],
    ref: { ...overview.gateways[0].ref, cluster: clusterName, name },
    owner,
  });
  const respond = (clusters: object[], gateways: object[]) => async () =>
    new Response(
      JSON.stringify({ clusters, gateways, backends: [], policies: [] }),
    );

  it.each([
    ['never read by this replica', {}],
    ['read before the outage', { lastSuccessAt: '2026-01-01T00:00:00.000Z' }],
  ])(
    'only updates reachable clusters when another one is down: %s',
    async (_, status) => {
      const { provider, connection } = setup(
        respond(
          [
            cluster('us'),
            cluster('eu', { reachable: false, error: 'timeout', ...status }),
          ],
          [gateway('us', 'gw'), gateway('eu', 'gw')],
        ),
      );
      await provider.connect(connection);
      expect(connection.applyMutation).toHaveBeenCalledTimes(1);
      expect(connection.applyMutation).toHaveBeenCalledWith({
        type: 'delta',
        added: [
          expect.objectContaining({
            entity: expect.objectContaining({
              metadata: expect.objectContaining({
                annotations: expect.objectContaining({
                  'backstage.io/managed-by-location':
                    expect.stringContaining('agentgateway:us/'),
                }),
              }),
            }),
          }),
        ],
        removed: [],
      });
    },
  );

  it('keeps newer entities when a replica with an older snapshot syncs during an outage', async () => {
    // Stands in for the catalog database, which all replicas share.
    const catalog = new Map<string, unknown>();
    const sync = async (response: () => Promise<Response>) => {
      const { provider, connection } = setup(response);
      connection.applyMutation.mockImplementation(async mutation => {
        if (mutation.type === 'full') {
          catalog.clear();
        }
        const items =
          mutation.type === 'full' ? mutation.entities : mutation.added;
        items.forEach(({ entity }) =>
          catalog.set(entity.metadata.title!, entity.spec?.owner),
        );
      });
      await provider.connect(connection);
    };
    const down = cluster('eu', {
      reachable: false,
      error: 'timeout',
      lastSuccessAt: '2026-01-01T00:00:00.000Z',
    });

    // Replica A has read the latest state: "new" was added, "deleted" is gone
    // and "changed" has another owner.
    const latest = [gateway('eu', 'changed', 'team-b'), gateway('eu', 'new')];
    await sync(respond([cluster('eu')], latest));
    const expected = new Map([
      ['changed', 'team-b'],
      ['new', 'team-a'],
    ]);
    expect(catalog).toEqual(expected);

    // Replica B last read the cluster before those changes.
    const outdated = [gateway('eu', 'changed'), gateway('eu', 'deleted')];
    await sync(respond([down], outdated));
    expect(catalog).toEqual(expected);

    // Removals resume once the cluster can be read again.
    await sync(respond([cluster('eu')], [gateway('eu', 'new')]));
    expect(catalog).toEqual(new Map([['new', 'team-a']]));
  });
});
