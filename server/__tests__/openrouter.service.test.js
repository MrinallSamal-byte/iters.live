/**
 * @jest-environment node
 */

describe('OpenRouterService', () => {
    const originalEnv = process.env;

    beforeEach(() => {
        jest.resetModules();
        // Isolation: strip any OPENROUTER_*_MODEL* / GEMINI_* vars from the
        // runner shell so resolved-model order assertions below always see
        // the code defaults, regardless of local .env/shell configuration.
        const env = { ...originalEnv };
        Object.keys(env).forEach((key) => {
            if (/^OPENROUTER_.*MODEL/.test(key) || /^GEMINI_/.test(key)) {
                delete env[key];
            }
        });
        process.env = {
            ...env,
            OPENROUTER_API_KEY: 'sk-or-v1-test-key-12345678901234567890'
        };
        global.fetch = jest.fn();
    });

    afterEach(() => {
        process.env = originalEnv;
        delete global.fetch;
        jest.restoreAllMocks();
    });

    it('resolves preferred chat models that still exist in the live catalog', async () => {
        global.fetch.mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                data: [
                    {
                        id: 'nvidia/nemotron-3.5-lightning:free',
                        architecture: {
                            input_modalities: ['text'],
                            output_modalities: ['text']
                        }
                    },
                    {
                        id: 'google/gemma-4-26b-a4b-it:free',
                        architecture: {
                            input_modalities: ['text', 'image'],
                            output_modalities: ['text']
                        }
                    }
                ]
            })
        });

        const service = require('../services/openrouter.service');
        const resolved = await service.getResolvedModels('chatbot');

        expect(resolved).toEqual([
            'google/gemma-4-26b-a4b-it:free',
            'nvidia/nemotron-3.5-lightning:free'
        ]);
    });

    it('resolves the removed captcha use-case to chatbot defaults when the catalog lookup fails', async () => {
        global.fetch.mockRejectedValueOnce(new Error('network down'));

        const service = require('../services/openrouter.service');
        const resolved = await service.getResolvedModels('captcha');

        // The dead captcha use-case was removed (zero prod callers); unknown
        // use-cases now fall back to the chatbot defaults/catalog discovery.
        expect(resolved).toEqual([
            'google/gemma-4-26b-a4b-it:free',
            'nvidia/nemotron-3.5-lightning:free',
            'google/gemma-4-31b-it:free',
            'nvidia/nemotron-3.5-super-vl:free',
            'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
            'meta/muse-ember-1.1:free'
        ]);
        expect(resolved).toEqual(await service.getResolvedModels('chatbot'));
    });
});
