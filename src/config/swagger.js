const swaggerJSDoc = require('swagger-jsdoc');

const options = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'Bankout Crypto Project',
      version: '1.0.0',
      description: 'API documentation for Bankout Crypto application',
    },
    components: {
      securitySchemes: {
        BearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
      responses: {
        // Il 401 era muto: stesso stato e corpo vuoto per tre guasti diversi.
        // Ora porta un `code` che dice quale rimedio ha senso.
        UnauthorizedError: {
          description:
            'Unauthorized - the token is missing, is not valid, or no longer resolves to a device. ' +
            'TOKEN_MISSING and TOKEN_INVALID are fixed by authenticating again; DEVICE_UNKNOWN is not, ' +
            'because for this installation a new login will resolve to nothing either.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  result: {
                    type: 'boolean',
                    example: false,
                  },
                  message: {
                    type: 'string',
                    example: 'Authentication token invalid',
                  },
                  code: {
                    type: 'string',
                    enum: ['TOKEN_MISSING', 'TOKEN_INVALID', 'DEVICE_UNKNOWN'],
                    example: 'TOKEN_INVALID',
                  },
                },
              },
            },
          },
        },
        ForbiddenError: {
          description: 'Forbidden - You do not have permission to access this resource.',
          content: {
            'text/plain': {
              schema: {
                type: 'string',
                example: 'Forbidden',
              },
            },
          },
        },
        // Il fallimento definitivo: riprovare la stessa richiesta dara' sempre
        // lo stesso esito. Si riconosce dalla presenza di `code`, che un 500
        // non puo' portare perche' il suo corpo viene sostituito.
        DefinitiveFailure: {
          description:
            'Definitive failure - retrying the same request will not change the outcome. ' +
            'The `code` field names the case and is stable across releases.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  result: {
                    type: 'boolean',
                    example: false,
                  },
                  message: {
                    type: 'string',
                    example: 'wallet_id is required',
                  },
                  code: {
                    type: 'string',
                    enum: [
                      'BAD_REQUEST',
                      'NOT_FOUND',
                      'NO_FIELDS',
                      'LAST_ACTIVE_WALLET',
                      'WALLET_ID_EXISTS',
                      'INVALID_CREDENTIALS',
                      'TOKEN_MISSING',
                      'TOKEN_INVALID',
                      'DEVICE_UNKNOWN',
                      'INVALID_SIGNATURE',
                    ],
                    example: 'BAD_REQUEST',
                  },
                },
              },
            },
          },
        },
        // Il limitatore ha respinto la richiesta. Nessun `code`: aspettare e
        // riprovare e' esattamente cio' che il chiamante deve fare.
        RateLimited: {
          description:
            'Too many requests - the rate limiter rejected this one. The body carries no `code`, ' +
            'because waiting and trying again is what the caller should do. The standard ' +
            'RateLimit headers say how long to wait.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  result: {
                    type: 'boolean',
                    example: false,
                  },
                  message: {
                    type: 'string',
                    example: 'Too many requests',
                  },
                },
              },
            },
          },
        },
        ServerError: {
          description:
            'Temporary failure - the detail is withheld and recorded in the server log, so the ' +
            'body is always exactly this and never carries a `code`. The absence of `code` is ' +
            'what tells a retrying client that trying again later may succeed.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  result: {
                    type: 'boolean',
                    example: false,
                  },
                  message: {
                    type: 'string',
                    example: 'Internal server error',
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  apis: ['./src/server/**/*.js'], // Path to API routes
};

const swaggerSpec = swaggerJSDoc(options);
module.exports = swaggerSpec;
