// Generated from api/openapi.yaml by `npm run gen:contract`. Do not edit.
/* eslint-disable */
export const spec: any = {
  "openapi": "3.1.0",
  "info": {
    "title": "Dalmatian API",
    "version": "1"
  },
  "security": [
    {
      "bearer": []
    }
  ],
  "paths": {
    "/": {
      "get": {
        "operationId": "getIndex",
        "summary": "List what this API offers",
        "security": [],
        "description": "What this API offers. The links name the documentation, this OpenAPI description, the plans and where to sign in. The MCP links are present only when the deployment serves MCP, the sign-up link only when sign-up is open, and the upgrade link only when it takes new upgrades. The routes are every operation of this OpenAPI description, on every deployment.",
        "responses": {
          "200": {
            "description": "The index",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ApiIndex"
                }
              }
            }
          }
        }
      }
    },
    "/openapi.json": {
      "get": {
        "operationId": "getOpenApi",
        "summary": "Get this OpenAPI description",
        "security": [],
        "description": "This OpenAPI description, with the deployment's own address in servers.",
        "responses": {
          "200": {
            "description": "The OpenAPI 3.1 document",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/OpenApiDocument"
                }
              }
            }
          }
        }
      }
    },
    "/plans": {
      "get": {
        "operationId": "listPublicPlans",
        "summary": "List plans, prices and how to upgrade, without a token",
        "security": [],
        "description": "The plans with their prices and limits, and how an agent starts an upgrade. Needs no token and never calls Stripe. GET /v1/plans, which needs a token, reads the price from Stripe; that is the price a checkout charges.",
        "responses": {
          "200": {
            "description": "The plans, in the order of GET /v1/plans",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/PublicPlans"
                }
              }
            }
          }
        }
      }
    },
    "/.well-known/oauth-authorization-server": {
      "get": {
        "operationId": "getSignInMetadata",
        "summary": "Get the sign-in metadata",
        "security": [],
        "responses": {
          "200": {
            "description": "OAuth server metadata (RFC 8414)",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/OAuthMetadata"
                }
              }
            }
          }
        }
      }
    },
    "/v1/me": {
      "parameters": [
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "get": {
        "operationId": "getMe",
        "summary": "Get the caller and their teams",
        "responses": {
          "200": {
            "description": "The caller and their teams",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Me"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      },
      "delete": {
        "operationId": "deleteMe",
        "summary": "Close the caller's account",
        "description": "Closes the caller's Dalmatian account. A person's bearer only. Every check runs before anything is written. The caller's personal team, and every shared team they are the only member of, is deleted as DELETE /v1/teams/{team} deletes a team, with its alert history and feedback; the caller's feedback in other teams is deleted; the caller leaves every other team; and the sign-in identity is deleted last. Every subscription on a deleted team that Stripe has not already ended, an unpaid or paused one included, is canceled at once, with no refund, and only when cancel_subscription is true. Safe to send again after a failure partway through.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/AccountDelete"
              }
            }
          }
        },
        "responses": {
          "204": {
            "description": "Account deleted"
          },
          "400": {
            "description": "confirm is missing or is not the caller's personal team slug (confirmation_required)",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "The caller is the last owner of a shared team that has other members (last_owner, details.teams); a team that would be deleted still has monitors or an upgrade in progress (team_not_empty, details.teams); or one has a subscription Stripe has not ended and cancel_subscription is not true (subscription_active, details.teams)",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "Malformed body, or the caller is a team token",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "500": {
            "description": "A step failed partway through (internal); the person can still sign in, and the same request finishes the deletion",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "The deployment cannot delete sign-in identities or reach Stripe (internal); nothing was written",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/plans": {
      "parameters": [
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "get": {
        "operationId": "listPlans",
        "summary": "List plans with the prices Stripe charges",
        "description": "Every plan in the catalogue: its id, its monitor limit, whether it can be bought with POST /v1/teams/{team}/upgrade, and the price of a plan that can. The same for every caller: it names no team and shows no subscription, customer or Stripe identifier. Any bearer the API accepts may read it, a person in no team and a team token included. The price is read from the Stripe price the plan's lookup_key names; when the deployment cannot read it (no Stripe configuration, no active price for the plan, a price that is not a flat recurring amount, such as a tiered price or one with no recurring interval, or a failed Stripe call) the plan is still listed with a null price, and this route never fails for that reason. A null price does not make the plan unpurchasable in the listing, but POST /upgrade answers 503 while the deployment has no active price for it.",
        "responses": {
          "200": {
            "description": "The catalogue, in the order the API lists it",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Plans"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams": {
      "parameters": [
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "post": {
        "operationId": "createTeam",
        "summary": "Create a team",
        "description": "Creates a team. The caller becomes its owner, and the team starts on the personal plan's limit. A person's bearer only. A person may have created at most 10 teams that still exist.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/TeamCreate"
              }
            }
          }
        },
        "responses": {
          "201": {
            "description": "Team created",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/TeamSummary"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "The caller has created the most teams allowed (quota_exceeded)",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "Malformed body, the slug is taken or reserved, or the caller is a team token",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/signup": {
      "parameters": [
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "post": {
        "operationId": "signUp",
        "summary": "Open an unclaimed account without a sign-in",
        "security": [],
        "description": "Opens an unclaimed team without a login. The response carries the team and a team token; no other call returns that token. The team must be claimed within 14 days (claim_by) or its monitors stop, and it is deleted after 30 days (delete_at). A team that has not applied a monitor 24 hours after it was opened, and is still unclaimed, is deleted then, which frees its place in the total cap; claim_by and delete_at do not show this. The hosted service allows 3 sign-ups per IP address per UTC day and limits the open (unclaimed) teams in total; a self-hosted service can set both.",
        "responses": {
          "201": {
            "description": "Unclaimed team created",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/SignupResult"
                }
              }
            }
          },
          "429": {
            "description": "Too many sign-ups from this address, or sign-up is closed (rate_limited)",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams/{team}/claim": {
      "parameters": [
        {
          "$ref": "#/components/parameters/team"
        },
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "post": {
        "operationId": "claimTeam",
        "summary": "Claim an unclaimed account",
        "description": "Claims an unclaimed team for the caller, a person. The team becomes theirs on the personal plan, with its monitors, channels and alerts as they were. The claim cancels every token the team had while it was unclaimed, the one in the body included: the next request with it answers 401. Go on with the person's access token; for an agent or a CI job that runs without them, the owner issues a new team token. A refused claim cancels nothing. Every refusal other than the created-teams limit (unknown team, wrong or revoked token, a token of another team, an already claimed or expired team) is the same 404 not_found. That includes a claim repeated after its answer was lost: GET /v1/me as the person then lists the team.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "token"
                ],
                "additionalProperties": false,
                "properties": {
                  "token": {
                    "type": "string",
                    "description": "The team token that sign-up returned"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Team claimed; signup_token says that the old token is cancelled and what to use instead",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/TeamSummary"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "The caller already created the maximum number of teams (quota_exceeded)",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or it is not unclaimed",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "Malformed body, or the caller is a team token",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams/{team}": {
      "parameters": [
        {
          "$ref": "#/components/parameters/team"
        },
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "patch": {
        "operationId": "updateTeam",
        "summary": "Rename a team",
        "description": "Renames the team; the slug does not change. Owners only, with a person's bearer.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/TeamUpdate"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Team renamed",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/TeamSummary"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "The caller is a member but not an owner (forbidden)",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or the caller is not a member",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "Malformed body, or the caller is a team token",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      },
      "delete": {
        "operationId": "deleteTeam",
        "summary": "Delete a team",
        "description": "Deletes the team, its members, invites, channels and tokens, and its alert history. Refused while the team has any monitor or an upgrade in progress (team_not_empty): prune the monitors, or let the upgrade finish first. Then refused while Stripe holds a subscription of the team that has not ended, an unpaid or paused one included (subscription_active): cancel it in the billing portal and delete the team once it has ended, or send cancel_subscription true to cancel it at once, with no refund. A refused delete cancels none of these. It can still have run a cancel that was already owed before the request, of an unpaid or paused subscription that a newer one had replaced; that cancel is not undone. The slug is not reused. A personal team cannot be deleted. Owners only, with a person's bearer. Safe to send again after a failure partway through.",
        "requestBody": {
          "required": false,
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/TeamDelete"
              }
            }
          }
        },
        "responses": {
          "204": {
            "description": "Team deleted"
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "The caller is a member but not an owner (forbidden)",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or the caller is not a member",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "The team still has monitors or an upgrade in progress (team_not_empty), or, when it has neither, a subscription Stripe has not ended and cancel_subscription is not true (subscription_active, details.teams). Before cancel_subscription existed, a live subscription answered team_not_empty",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "Malformed body, the team is the caller's personal team (slug u-…), or the caller is a team token",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "500": {
            "description": "A step failed partway through (internal), for example the cancel in Stripe, a queued Stripe action of the team (pendingActions) or deleting its alert history; the same request finishes the deletion",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "Stripe is not configured, or could not say which subscriptions of the team have not ended (internal). The team was not deleted, and nothing was canceled unless it was already owed before the request",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams/{team}/members": {
      "parameters": [
        {
          "$ref": "#/components/parameters/team"
        },
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "get": {
        "operationId": "listMembers",
        "summary": "List a team's members",
        "description": "The team's people and organizations, ordered by principal. Team tokens are listed under /tokens, not here. Any member, team tokens included. Organization members are added by operators and can be removed here.",
        "responses": {
          "200": {
            "description": "Members of the team",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Members"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or the caller is not a member",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams/{team}/members/{principal}": {
      "parameters": [
        {
          "$ref": "#/components/parameters/team"
        },
        {
          "$ref": "#/components/parameters/principal"
        },
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "patch": {
        "operationId": "updateMember",
        "summary": "Change a member's role",
        "description": "Changes a member's role. A team always keeps at least one person as owner; an organization member's role does not count. Owners only, with a person's bearer.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/MemberUpdate"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Role changed",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Member"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "The caller is a member but not an owner (forbidden)",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, the caller is not a member, or no member has this principal",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "Malformed body, the change would leave no owner, or the caller is a team token",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      },
      "delete": {
        "operationId": "removeMember",
        "summary": "Remove a member",
        "description": "Removes a member, a person or an organization. An owner may remove anyone; any person may remove themselves, which is leaving the team. A team always keeps at least one person as owner. A person's bearer only.",
        "responses": {
          "204": {
            "description": "Member removed"
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "The caller is not an owner and the principal is not their own (forbidden)",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, the caller is not a member, or no member has this principal",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "The removal would leave no owner, or the caller is a team token",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams/{team}/invites": {
      "parameters": [
        {
          "$ref": "#/components/parameters/team"
        },
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "get": {
        "operationId": "listInvites",
        "summary": "List a team's open invites",
        "description": "The team's invites that are neither redeemed, revoked nor expired, never their codes. Owners only, with a person's bearer.",
        "responses": {
          "200": {
            "description": "Open invites of the team",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Invites"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "The caller is a member but not an owner (forbidden)",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or the caller is not a member",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "The caller is a team token",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      },
      "post": {
        "operationId": "createInvite",
        "summary": "Invite a person to a team",
        "description": "Creates a one-time invite. The code is returned once; whoever redeems it with POST /v1/invites/accept joins the team with the invite's role. It expires after 7 days. A team holds at most 50 open invites. Owners only, with a person's bearer.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/InviteCreate"
              }
            }
          }
        },
        "responses": {
          "201": {
            "description": "Invite created",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/InviteIssued"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "The caller is not an owner (forbidden), or the team has its maximum number of open invites (quota_exceeded)",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or the caller is not a member",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "Malformed body, or the caller is a team token",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams/{team}/invites/{id}": {
      "parameters": [
        {
          "$ref": "#/components/parameters/team"
        },
        {
          "$ref": "#/components/parameters/inviteId"
        },
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "delete": {
        "operationId": "revokeInvite",
        "summary": "Revoke an invite",
        "description": "Revokes an open invite; its code stops working. Owners only, with a person's bearer.",
        "responses": {
          "204": {
            "description": "Invite revoked"
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "The caller is a member but not an owner (forbidden)",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or no open invite with this id in the team",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "The caller is a team token",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/invites/accept": {
      "parameters": [
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "post": {
        "operationId": "acceptInvite",
        "summary": "Accept an invite",
        "description": "Redeems an invite code: the caller joins its team with the invite's role and label, and the code stops working. A caller who is already a member gets the team back, and the code stays open. The code goes in the body, never the URL. A person's bearer only.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/InviteAccept"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "The team the caller now belongs to",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/TeamSummary"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "No open invite has this code (unknown, redeemed, revoked or expired); the message never repeats the code",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "Malformed body, or the caller is a team token",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/schema": {
      "parameters": [
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "get": {
        "operationId": "getMonitorSchema",
        "summary": "Get the monitor schema",
        "responses": {
          "200": {
            "description": "Supported networks, severities, channel types and check parameters",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Schema"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams/{team}/channels": {
      "parameters": [
        {
          "$ref": "#/components/parameters/team"
        },
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "get": {
        "operationId": "listChannels",
        "summary": "List a team's channels",
        "responses": {
          "200": {
            "description": "Channels of the team",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Channels"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or the caller is not a member",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      },
      "post": {
        "operationId": "createChannel",
        "summary": "Add a channel",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/ChannelCreate"
              }
            }
          }
        },
        "responses": {
          "201": {
            "description": "Channel created",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ChannelCreated"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or the caller is not a member",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "Duplicate name, unknown type or malformed body, or on an unclaimed team a type other than discord or slack (a webhook channel needs the team claimed)",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams/{team}/channels/{name}": {
      "parameters": [
        {
          "$ref": "#/components/parameters/team"
        },
        {
          "$ref": "#/components/parameters/name"
        },
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "delete": {
        "operationId": "deleteChannel",
        "summary": "Delete a channel",
        "responses": {
          "204": {
            "description": "Channel deleted"
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team or channel not found",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "A monitor still references the channel",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams/{team}/channels/{name}/test": {
      "parameters": [
        {
          "$ref": "#/components/parameters/team"
        },
        {
          "$ref": "#/components/parameters/name"
        },
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "post": {
        "operationId": "testChannel",
        "summary": "Send a test alert to a channel",
        "description": "Sends one test alert to the channel, so a person can see alerts arrive before a real event fires. The message is marked as a test: its title starts with \"Test alert\", it says no on-chain event happened, and a webhook payload carries test: true. It writes no alert history and is not queued for retry; only a short 429 from the destination gets one inline retry within the same request. Any member may send one, team tokens included; a team may send at most 5 a minute over all its channels. The body is optional; naming a monitor puts it in the message. What the channel's destination answered comes back with a 200.",
        "requestBody": {
          "required": false,
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/ChannelTest"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Sent, or refused by the destination (delivered false, with the reason)",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ChannelTestResult"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team, channel or monitor not found",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "Malformed body, or the monitor does not alert this channel",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "429": {
            "description": "The team has sent 5 test alerts this minute (rate_limited); Retry-After says when to try again",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams/{team}/tokens": {
      "parameters": [
        {
          "$ref": "#/components/parameters/team"
        },
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "get": {
        "operationId": "listTokens",
        "summary": "List a team's tokens",
        "description": "The team's unrevoked tokens, never their secrets. A person's bearer only; a team token is refused.",
        "responses": {
          "200": {
            "description": "Tokens of the team",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Tokens"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or the caller is not a member",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "The caller is a team token",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      },
      "post": {
        "operationId": "createToken",
        "summary": "Create a team token",
        "description": "Issues a team-scoped bearer token for an agent or CI job. The value is returned once. A person's bearer only.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/TokenCreate"
              }
            }
          }
        },
        "responses": {
          "201": {
            "description": "Token issued",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/TokenIssued"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "The team has its maximum number of unrevoked tokens (quota_exceeded)",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or the caller is not a member",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "Malformed body, or the caller is a team token",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams/{team}/tokens/{id}": {
      "parameters": [
        {
          "$ref": "#/components/parameters/team"
        },
        {
          "$ref": "#/components/parameters/tokenId"
        },
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "delete": {
        "operationId": "revokeToken",
        "summary": "Revoke a team token",
        "description": "Revokes the token; the next request that presents it is refused. A person's bearer only.",
        "responses": {
          "204": {
            "description": "Token revoked"
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or no unrevoked token with this id in the team",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "The caller is a team token",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams/{team}/monitors": {
      "parameters": [
        {
          "$ref": "#/components/parameters/team"
        },
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "get": {
        "operationId": "listMonitors",
        "summary": "List a team's monitors",
        "responses": {
          "200": {
            "description": "Monitors and the team revision",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/MonitorSet"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or the caller is not a member",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      },
      "put": {
        "operationId": "applyMonitors",
        "summary": "Apply a set of monitors",
        "parameters": [
          {
            "name": "If-Match",
            "in": "header",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/ApplyRequest"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Applied; revision incremented unless nothing changed",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/MonitorSet"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "Quota exceeded",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or the caller is not a member",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "plan_required or prune_required",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "412": {
            "description": "stale_revision, details.current_revision",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "validation_failed or unsupported_network",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "500": {
            "description": "internal. The apply did not confirm that the change is live, and the response alone does not say whether anything was stored. With details.current_revision, that revision is stored but its compile trigger was not confirmed queued: the engine may still run earlier rules, though the trigger may also have been queued, or another apply's trigger may compile the stored set anyway. Without details, the server could not confirm either the write or the trigger (for example, it has no compile queue configured, or the store's response was lost). Recover by reading GET /v1/teams/{team}/monitors for the current revision and monitors, then planning and applying the intended set at that revision; an apply that changes nothing re-queues the compile trigger without a new revision. Replaying the original request is not a reliable recovery: if the revision has advanced since it was planned, its If-Match is stale and it returns 412; if the revision has not advanced, it may succeed or fail again.",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams/{team}/plan": {
      "parameters": [
        {
          "$ref": "#/components/parameters/team"
        },
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "post": {
        "operationId": "planMonitors",
        "summary": "Preview what an apply would change",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/PlanRequest"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Plan for the requested change; changes nothing",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/PlanResult"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or the caller is not a member",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "412": {
            "description": "stale_revision, details.current_revision",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "validation_failed or unsupported_network",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams/{team}/status": {
      "parameters": [
        {
          "$ref": "#/components/parameters/team"
        },
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "get": {
        "operationId": "getStatus",
        "summary": "Get the status of a team's monitors",
        "responses": {
          "200": {
            "description": "Monitor states and recent alert counts",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Status"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or the caller is not a member",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams/{team}/alerts": {
      "parameters": [
        {
          "$ref": "#/components/parameters/team"
        },
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "get": {
        "operationId": "listAlerts",
        "summary": "List a team's alerts",
        "parameters": [
          {
            "name": "monitor",
            "in": "query",
            "required": false,
            "schema": {
              "type": "string"
            }
          },
          {
            "name": "since",
            "in": "query",
            "required": false,
            "schema": {
              "type": "string",
              "pattern": "^[0-9]+[hd]$"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "Alerts, newest first",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Alerts"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or the caller is not a member",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "validation_failed",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams/{team}/upgrade": {
      "parameters": [
        {
          "$ref": "#/components/parameters/team"
        },
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "post": {
        "operationId": "startUpgrade",
        "summary": "Start an upgrade to a paid plan",
        "description": "Starts a paid-plan upgrade and returns a Stripe-hosted Checkout URL for a person to open and pay. Any member identity may start one, team tokens included, because only a person on Stripe's page can pay. Asking again for the same plan while the team's attempt is pending, with its expires_at more than 5 minutes away, returns that attempt unchanged, so an agent that asks twice gets the same link. A pending attempt for another plan, or one about to expire, is expired first. The response can show a state other than pending when the Stripe webhook moved the attempt before this request stored its Checkout response.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/UpgradeRequest"
              }
            }
          }
        },
        "responses": {
          "201": {
            "description": "The team's current upgrade attempt",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Upgrade"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or the caller is not a member",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "already_subscribed: the team's subscription is live (active, trialing or past_due). The Billing Portal cancels it, updates the card or shows invoices; it does not change plans. upgrade_in_progress: an attempt is reserving (60 seconds old or less) or processing, its link was paid while this request tried to replace it, or a concurrent request won the reservation twice. details names the attempt, with upgrade_id and state together, whenever there is one; the reservation-contention case names none.",
            "headers": {
              "Retry-After": {
                "description": "Sent as 2 with upgrade_in_progress while the attempt is still reserving",
                "schema": {
                  "type": "integer",
                  "const": 2
                }
              }
            },
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/UpgradeConflict"
                }
              }
            }
          },
          "422": {
            "description": "validation_failed; plan is not a purchasable plan in GET /v1/plans, or the body is malformed",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "internal. Billing is off when the deployment has no Stripe configuration; the message is then exactly \"billing is not configured on this deployment\". That refusal comes after the body is validated and before anything is stored or Stripe is called, so this request creates nothing; records that already exist are left unchanged, such as an earlier attempt or the team's Stripe Customer. Any other 503 means a Stripe call failed (finding or creating the Customer, settling the current attempt, looking up the plan's price, or creating the Checkout Session) or the plan has no Stripe price yet. Depending on the step, a new attempt may or may not have been reserved; a reserved one stays reserving until recovery settles it. The caller cannot tell from this answer whether an upgrade started, so read GET /upgrade before retrying.",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      },
      "get": {
        "operationId": "getUpgrade",
        "summary": "Get the state of a team's upgrade",
        "description": "The team's current upgrade attempt, the team's current plan and limit, and its subscription's billing state. A pending attempt past its expires_at is resolved from Stripe, never from the clock alone, so a paid link is never reported expired. Poll until the state is terminal (complete, failed, expired, abandoned or duplicate). Any member identity may read it, team tokens included; it shows no card or invoice detail. To cancel, update the card or see invoices, an owner opens POST /billing-portal.",
        "responses": {
          "200": {
            "description": "The current attempt, or null if the team never started one; the team's plan and limit; and the subscription that owns, or last owned, the team's paid plan, or null if none ever did",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/UpgradeStatus"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or the caller is not a member",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams/{team}/billing-portal": {
      "parameters": [
        {
          "$ref": "#/components/parameters/team"
        },
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "post": {
        "operationId": "openBillingPortal",
        "summary": "Open the Billing Portal",
        "description": "Returns a Stripe Customer Portal URL for the team's Stripe Customer, where a person cancels the subscription, updates the card or views invoices; plan changes are not offered. Owners only, with a person's bearer; a team token is refused, because the portal shows the card's last four digits and can cancel the subscription. Starting an upgrade stays open to any member: only a person on Stripe's page can pay.",
        "responses": {
          "200": {
            "description": "Portal session created",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/BillingPortal"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "The caller is a member but not an owner (forbidden)",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or the caller is not a member",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "validation_failed. The caller is a team token, or the team has no Stripe Customer yet: the Customer is created by the team's first upgrade, so before that there is nothing to manage.",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "500": {
            "description": "internal, with the message \"internal error\", when the team has a Customer but the portal cannot be opened: the deployment has no Stripe configuration, the API could not establish exactly one active portal configuration marked for its use (an unmarked configuration is never used), or a Stripe call failed. No portal URL is returned. A failed session-creation call may still have created a portal session in Stripe if its response was lost.",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/v1/teams/{team}/feedback": {
      "parameters": [
        {
          "$ref": "#/components/parameters/team"
        },
        {
          "$ref": "#/components/parameters/dalmatianClient"
        },
        {
          "$ref": "#/components/parameters/dalmatianCommand"
        },
        {
          "$ref": "#/components/parameters/dalmatianSkill"
        }
      ],
      "post": {
        "operationId": "sendFeedback",
        "summary": "Send feedback",
        "description": "Sends feedback, a bug report or a feature request to the people who build Dalmatian, or records a gap: something a person asked for that Dalmatian cannot do, sent by their agent without a confirmation. Any member may send it, team tokens included, so an agent can report a problem it or its user hit. A 201 means the submission is recorded; delivery to the Dalmatian team is best effort, and a submission that could not be delivered stays recorded for the team to read later. No reply comes back through the API. Never include secrets: a message or context that contains a recognisable credential (a team token, a webhook URL, a private key block, a cloud, payment or code-host API key, a bearer token or JWT, an RPC URL with its key) is refused with validation_failed and is not stored. Transaction hashes and contract addresses are fine. A team may send at most 20 feedback, bug and feature submissions per UTC day. A gap is never refused for volume, does not count toward that limit and is kept indefinitely; the Dalmatian team is emailed about the first 50 gaps of a team's UTC day, and later ones are stored only. An unclaimed team is the exception: its gaps count toward the 20 a day and are refused with 403 past them, they expire after 180 days as other submissions do, and nothing it sends is emailed.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/FeedbackCreate"
              }
            }
          }
        },
        "responses": {
          "201": {
            "description": "Submission recorded; the id is its reference. Delivery to the Dalmatian team is best effort.",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Feedback"
                }
              }
            }
          },
          "401": {
            "description": "Unauthorized",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "quota_exceeded, carrying limit. The team has sent its 20 feedback, bug and feature submissions for the current UTC day. Never answered for a gap, except from an unclaimed team, whose gaps count toward the 20.",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "404": {
            "description": "Team not found, or the caller is not a member",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "validation_failed. A malformed body, or a message or context that appears to contain a credential; the message names the field and the kind of credential, never the value.",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    },
    "/webhooks/stripe": {
      "post": {
        "operationId": "receiveStripeEvent",
        "summary": "Receive a Stripe event",
        "security": [],
        "description": "Stripe's webhook endpoint, called by Stripe and never by the CLI. Authenticated by the Stripe-Signature header: HMAC-SHA256 with the endpoint's signing secret over \"<t>.<raw body>\", compared in constant time with every v1 value, with 300 seconds of timestamp tolerance. The handler does not apply an event's contents: it syncs the named subscription's current state from Stripe, so events may arrive late, twice or out of order. checkout.session.expired moves the attempt in its metadata to expired. An event without Dalmatian's metadata, or for an unknown team, changes nothing and is answered 200.",
        "parameters": [
          {
            "name": "Stripe-Signature",
            "in": "header",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "description": "A Stripe event object",
                "type": "object",
                "required": [
                  "id",
                  "type",
                  "data"
                ],
                "properties": {
                  "id": {
                    "type": "string"
                  },
                  "type": {
                    "type": "string"
                  },
                  "data": {
                    "type": "object",
                    "required": [
                      "object"
                    ],
                    "properties": {
                      "object": {
                        "type": "object"
                      }
                    }
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Event handled, or ignored and logged"
          },
          "400": {
            "description": "Signature verification failed; no detail is given"
          },
          "500": {
            "description": "internal. The event could not be applied yet; Stripe retries it",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        }
      }
    }
  },
  "components": {
    "securitySchemes": {
      "bearer": {
        "type": "http",
        "scheme": "bearer"
      }
    },
    "parameters": {
      "team": {
        "name": "team",
        "in": "path",
        "required": true,
        "description": "Team slug",
        "schema": {
          "type": "string"
        }
      },
      "name": {
        "name": "name",
        "in": "path",
        "required": true,
        "description": "Channel name",
        "schema": {
          "type": "string"
        }
      },
      "tokenId": {
        "name": "id",
        "in": "path",
        "required": true,
        "description": "Team token id",
        "schema": {
          "type": "string"
        }
      },
      "principal": {
        "name": "principal",
        "in": "path",
        "required": true,
        "description": "A member's principal, user:<id> or org:<id>, URL-encoded",
        "schema": {
          "type": "string"
        }
      },
      "inviteId": {
        "name": "id",
        "in": "path",
        "required": true,
        "description": "Invite id",
        "schema": {
          "type": "string"
        }
      },
      "dalmatianClient": {
        "name": "Dalmatian-Client",
        "in": "header",
        "required": false,
        "description": "The calling client and its version, `cli/<semver>`. The API keeps only major.minor, for released versions it knows; any other version is counted as `cli/other`.",
        "schema": {
          "type": "string",
          "maxLength": 64,
          "examples": [
            "cli/0.2.0"
          ]
        }
      },
      "dalmatianCommand": {
        "name": "Dalmatian-Command",
        "in": "header",
        "required": false,
        "description": "The CLI command that made the call, with its subcommand: `apply`, `plan`, `token issue`. Never its arguments or flags.",
        "schema": {
          "type": "string",
          "maxLength": 64,
          "examples": [
            "token issue"
          ]
        }
      },
      "dalmatianSkill": {
        "name": "Dalmatian-Skill",
        "in": "header",
        "required": false,
        "description": "The agent skill that ran the command, from the CLI's `DALMATIAN_SKILL` environment variable: `dalmatian-monitor`. Absent when a person runs the CLI directly.",
        "schema": {
          "type": "string",
          "maxLength": 64,
          "examples": [
            "dalmatian-monitor"
          ]
        }
      }
    },
    "schemas": {
      "ApiIndex": {
        "type": "object",
        "required": [
          "name",
          "description",
          "links",
          "routes"
        ],
        "additionalProperties": false,
        "properties": {
          "name": {
            "type": "string"
          },
          "description": {
            "type": "string"
          },
          "links": {
            "type": "object",
            "required": [
              "openapi",
              "plans",
              "authorization",
              "source"
            ],
            "description": "What the API offers, by name",
            "additionalProperties": {
              "type": "object",
              "required": [
                "url",
                "description"
              ],
              "additionalProperties": false,
              "properties": {
                "url": {
                  "type": "string",
                  "description": "An absolute URL; one with {team} takes a team slug there"
                },
                "description": {
                  "type": "string"
                }
              }
            }
          },
          "routes": {
            "type": "array",
            "minItems": 1,
            "description": "Every operation of this OpenAPI description, in its order",
            "items": {
              "type": "object",
              "required": [
                "method",
                "path",
                "summary"
              ],
              "additionalProperties": false,
              "properties": {
                "method": {
                  "type": "string",
                  "examples": [
                    "GET"
                  ]
                },
                "path": {
                  "type": "string",
                  "description": "As in this description, such as /v1/teams/{team}/monitors"
                },
                "summary": {
                  "type": "string"
                }
              }
            }
          }
        }
      },
      "OpenApiDocument": {
        "type": "object",
        "required": [
          "openapi",
          "info",
          "servers",
          "paths",
          "components"
        ],
        "properties": {
          "openapi": {
            "type": "string"
          },
          "info": {
            "type": "object"
          },
          "servers": {
            "type": "array",
            "minItems": 1,
            "items": {
              "type": "object",
              "required": [
                "url"
              ],
              "properties": {
                "url": {
                  "type": "string"
                }
              }
            }
          },
          "paths": {
            "type": "object"
          },
          "components": {
            "type": "object"
          }
        }
      },
      "PublicPlans": {
        "type": "object",
        "required": [
          "networks",
          "plans",
          "upgrade"
        ],
        "additionalProperties": false,
        "properties": {
          "networks": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "The chains this deployment watches, the same on every plan, such as ethereum_mainnet"
          },
          "plans": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/PublicPlan"
            }
          },
          "upgrade": {
            "$ref": "#/components/schemas/PublicUpgrade"
          }
        }
      },
      "PublicPlan": {
        "type": "object",
        "required": [
          "plan",
          "name",
          "description",
          "limits",
          "price"
        ],
        "additionalProperties": false,
        "properties": {
          "plan": {
            "type": "string",
            "description": "The plan id, as in GET /v1/plans"
          },
          "name": {
            "type": "string"
          },
          "description": {
            "type": "string"
          },
          "limits": {
            "type": "object",
            "required": [
              "monitors"
            ],
            "additionalProperties": false,
            "properties": {
              "monitors": {
                "type": [
                  "integer",
                  "null"
                ],
                "minimum": 0,
                "description": "Monitors a team can hold; null is unlimited"
              }
            }
          },
          "price": {
            "description": "Null for a paid plan on a deployment that does not sell plans",
            "oneOf": [
              {
                "$ref": "#/components/schemas/PublicPrice"
              },
              {
                "type": "null"
              }
            ]
          }
        }
      },
      "PublicPrice": {
        "type": "object",
        "required": [
          "amount",
          "currency",
          "interval",
          "interval_count",
          "display"
        ],
        "additionalProperties": false,
        "properties": {
          "amount": {
            "type": "integer",
            "minimum": 0,
            "description": "In the currency's smallest unit: 9900 with currency usd is 99.00 USD"
          },
          "currency": {
            "type": "string",
            "pattern": "^[a-z]{3}$",
            "description": "ISO 4217 code in lower case"
          },
          "interval": {
            "enum": [
              "day",
              "week",
              "month",
              "year"
            ]
          },
          "interval_count": {
            "type": "integer",
            "minimum": 1
          },
          "display": {
            "type": "string",
            "description": "The price as text, such as 99.00 USD per month, or free"
          }
        }
      },
      "PublicUpgrade": {
        "type": "object",
        "description": "How an agent starts an upgrade, or why this deployment takes none",
        "required": [
          "available"
        ],
        "additionalProperties": false,
        "properties": {
          "available": {
            "type": "boolean"
          },
          "reason": {
            "type": "string",
            "description": "Present when available is false"
          },
          "plans": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "The ids of the plans that can be bought"
          },
          "method": {
            "const": "POST"
          },
          "url": {
            "type": "string",
            "description": "The upgrade address; {team} is the team's slug"
          },
          "steps": {
            "type": "array",
            "items": {
              "type": "string"
            }
          }
        },
        "if": {
          "properties": {
            "available": {
              "const": true
            }
          }
        },
        "then": {
          "required": [
            "plans",
            "method",
            "url",
            "steps"
          ]
        },
        "else": {
          "required": [
            "reason"
          ]
        }
      },
      "Plans": {
        "type": "object",
        "required": [
          "plans"
        ],
        "additionalProperties": false,
        "properties": {
          "plans": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/CataloguePlan"
            }
          }
        }
      },
      "CataloguePlan": {
        "type": "object",
        "required": [
          "plan",
          "limit",
          "purchasable",
          "price"
        ],
        "additionalProperties": false,
        "properties": {
          "plan": {
            "type": "string",
            "pattern": "^[a-z][a-z0-9_-]{0,31}$",
            "description": "The plan id: the value of UpgradeRequest.plan, UpgradeStatus.plan and Subscription.plan, such as pro"
          },
          "limit": {
            "type": [
              "integer",
              "null"
            ],
            "minimum": 0,
            "description": "Monitors the plan admits; null is unlimited"
          },
          "purchasable": {
            "type": "boolean",
            "description": "Whether POST /upgrade accepts this plan. false for a plan nobody can buy, such as personal, the plan a person's team starts on."
          },
          "price": {
            "description": "The price of a purchasable plan; always null for a plan that is not purchasable",
            "oneOf": [
              {
                "$ref": "#/components/schemas/Price"
              },
              {
                "type": "null"
              }
            ]
          }
        },
        "if": {
          "properties": {
            "purchasable": {
              "const": false
            }
          }
        },
        "then": {
          "properties": {
            "price": {
              "type": "null"
            }
          }
        }
      },
      "Price": {
        "type": "object",
        "description": "The recurring price of the plan's Stripe price, as Stripe reports it; no Stripe identifier is exposed",
        "required": [
          "amount",
          "currency",
          "interval",
          "interval_count"
        ],
        "additionalProperties": false,
        "properties": {
          "amount": {
            "type": "integer",
            "minimum": 0,
            "description": "In the currency's smallest unit, as Stripe's unit_amount: 9900 with currency usd is 99.00 USD"
          },
          "currency": {
            "type": "string",
            "pattern": "^[a-z]{3}$",
            "description": "ISO 4217 code in lower case, as Stripe reports it, such as usd"
          },
          "interval": {
            "enum": [
              "day",
              "week",
              "month",
              "year"
            ],
            "description": "The billing period's unit"
          },
          "interval_count": {
            "type": "integer",
            "minimum": 1,
            "description": "Periods per billing cycle: 1 with month is monthly"
          }
        }
      },
      "TeamDelete": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "cancel_subscription": {
            "type": "boolean",
            "description": "true cancels every subscription of the team that Stripe has not ended, at once, with no refund; the rest of the paid period is lost"
          }
        }
      },
      "AccountDelete": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "confirm": {
            "type": "string",
            "description": "The caller's personal team slug (u-...), as GET /v1/me lists it, typed by the person"
          },
          "cancel_subscription": {
            "type": "boolean",
            "description": "true cancels every live subscription on a team being deleted at once, with no refund; the rest of the paid period is lost"
          }
        }
      },
      "UpgradeRequest": {
        "type": "object",
        "required": [
          "plan"
        ],
        "additionalProperties": false,
        "properties": {
          "plan": {
            "type": "string",
            "minLength": 1,
            "description": "A plan GET /v1/plans lists as purchasable, such as pro"
          }
        }
      },
      "UpgradeState": {
        "description": "reserving: the attempt is recorded and its Checkout Session may or may not exist. pending: the session is open and its URL has been returned. processing: the session is complete and its subscription has not taken ownership: it is incomplete, or live but its session unpaid, or not yet synced. complete: the attempt's subscription took ownership of the team's plan. failed: the subscription ended without becoming live. expired: Stripe expired the session. abandoned: a stale reservation for which Stripe holds no session. duplicate: the subscription became live while another live subscription owned the team; it is canceled and its payment refunded. The last five are terminal.",
        "enum": [
          "reserving",
          "pending",
          "processing",
          "complete",
          "failed",
          "expired",
          "abandoned",
          "duplicate"
        ]
      },
      "Upgrade": {
        "type": "object",
        "description": "url and expires_at are null only while the session is not known, which a webhook can cause by moving the attempt before the route stores its Checkout response. A pending attempt always has both.",
        "required": [
          "upgrade_id",
          "plan",
          "url",
          "expires_at",
          "state"
        ],
        "additionalProperties": false,
        "properties": {
          "upgrade_id": {
            "type": "string",
            "pattern": "^upg_[A-Za-z0-9]{16,64}$"
          },
          "plan": {
            "type": "string",
            "description": "The plan this attempt buys"
          },
          "url": {
            "type": [
              "string",
              "null"
            ],
            "pattern": "^https://[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)+(/[^\\s]*)?$",
            "description": "The Stripe Checkout URL; an https URL with a host"
          },
          "expires_at": {
            "type": [
              "string",
              "null"
            ],
            "pattern": "^[0-9]{4}-((0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])|(0[469]|11)-(0[1-9]|[12][0-9]|30)|02-(0[1-9]|1[0-9]|2[0-9]))T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\\.[0-9]+)?Z$",
            "description": "ISO 8601 UTC, such as 2026-12-07T19:00:00Z; when the Checkout link stops working. Months and days are range-checked; February 29 is not checked against leap years."
          },
          "state": {
            "$ref": "#/components/schemas/UpgradeState"
          }
        },
        "if": {
          "properties": {
            "state": {
              "const": "pending"
            }
          }
        },
        "then": {
          "properties": {
            "url": {
              "type": "string"
            },
            "expires_at": {
              "type": "string"
            }
          }
        }
      },
      "UpgradeConflict": {
        "description": "The upgrade route's 409; an Error whose code is one of the two upgrade conflicts.",
        "allOf": [
          {
            "$ref": "#/components/schemas/Error"
          },
          {
            "type": "object",
            "properties": {
              "error": {
                "type": "object",
                "properties": {
                  "code": {
                    "enum": [
                      "already_subscribed",
                      "upgrade_in_progress"
                    ]
                  },
                  "details": {
                    "type": "object",
                    "dependentRequired": {
                      "upgrade_id": [
                        "state"
                      ],
                      "state": [
                        "upgrade_id"
                      ]
                    }
                  }
                }
              }
            }
          }
        ]
      },
      "UpgradeStatus": {
        "type": "object",
        "required": [
          "upgrade",
          "plan",
          "limit",
          "subscription"
        ],
        "additionalProperties": false,
        "properties": {
          "upgrade": {
            "oneOf": [
              {
                "$ref": "#/components/schemas/Upgrade"
              },
              {
                "type": "null"
              }
            ]
          },
          "plan": {
            "type": "string",
            "description": "The team's current plan"
          },
          "limit": {
            "type": [
              "integer",
              "null"
            ],
            "minimum": 0,
            "description": "The team's current monitor limit; null is unlimited"
          },
          "subscription": {
            "oneOf": [
              {
                "$ref": "#/components/schemas/Subscription"
              },
              {
                "type": "null"
              }
            ]
          }
        }
      },
      "Subscription": {
        "type": "object",
        "description": "The Stripe subscription that owns, or last owned, the team's paid plan. It is kept after it stops being live, so a canceled one still shows here while the team is back on its earlier plan; the team's plan and limit are the top-level fields, never this one's. A second subscription that was canceled and refunded as a duplicate never shows here.",
        "required": [
          "plan",
          "status",
          "current_period_end",
          "cancels_at",
          "renews"
        ],
        "additionalProperties": false,
        "properties": {
          "plan": {
            "type": [
              "string",
              "null"
            ],
            "description": "The catalogue plan the subscription's price stands for, such as pro"
          },
          "status": {
            "description": "Stripe's subscription status as of the last webhook sync. active and trialing hold the paid plan. past_due: a renewal payment failed and Stripe is retrying it; the team keeps the paid plan meanwhile, and the card can be updated in the billing portal. canceled, unpaid, paused, incomplete and incomplete_expired do not hold it.",
            "enum": [
              "incomplete",
              "incomplete_expired",
              "trialing",
              "active",
              "past_due",
              "canceled",
              "unpaid",
              "paused"
            ]
          },
          "current_period_end": {
            "type": [
              "string",
              "null"
            ],
            "pattern": "^[0-9]{4}-((0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])|(0[469]|11)-(0[1-9]|[12][0-9]|30)|02-(0[1-9]|1[0-9]|2[0-9]))T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\\.[0-9]+)?Z$",
            "description": "ISO 8601 UTC; the end of the period already paid for, as of the last sync. It is not a promise of renewal: a subscription canceled in the portal stays active until this time and then ends. Null when Stripe did not report one."
          },
          "cancels_at": {
            "type": [
              "string",
              "null"
            ],
            "pattern": "^[0-9]{4}-((0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])|(0[469]|11)-(0[1-9]|[12][0-9]|30)|02-(0[1-9]|1[0-9]|2[0-9]))T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\\.[0-9]+)?Z$",
            "description": "ISO 8601 UTC; when a cancellation scheduled in Stripe ends the subscription, as of the last sync. A cancel in the billing portal schedules one at current_period_end; the subscription stays active, and the team keeps the paid plan, until then. Null when none is scheduled, including after the cancellation is undone in the portal. Stripe keeps it once the subscription has ended, so a canceled one may show the time it ended."
          },
          "renews": {
            "type": "boolean",
            "description": "Whether the subscription renews at current_period_end: true when status is active or trialing and cancels_at is null, false otherwise."
          }
        }
      },
      "BillingPortal": {
        "type": "object",
        "required": [
          "url"
        ],
        "additionalProperties": false,
        "properties": {
          "url": {
            "type": "string",
            "description": "The Stripe Customer Portal URL for the team"
          }
        }
      },
      "FeedbackCreate": {
        "type": "object",
        "required": [
          "type",
          "message"
        ],
        "additionalProperties": false,
        "properties": {
          "type": {
            "enum": [
              "feedback",
              "bug",
              "feature",
              "gap"
            ],
            "description": "bug: something broke; feature: something missing, written and sent by the person; feedback: anything else; gap: something the person asked for that Dalmatian cannot do, recorded by their agent without a confirmation"
          },
          "message": {
            "type": "string",
            "minLength": 1,
            "maxLength": 4000,
            "pattern": "^(?=[\\s\\S]*\\S)[^\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]+$",
            "description": "What happened or what is wanted, in plain words; line breaks and tabs allowed, other control characters not, and not only whitespace. Never a secret."
          },
          "context": {
            "type": "object",
            "additionalProperties": false,
            "description": "Optional pointers that help the Dalmatian team reproduce it. Each field is one line with no control characters.",
            "properties": {
              "monitor": {
                "type": "string",
                "minLength": 1,
                "maxLength": 64,
                "pattern": "^[^\\x00-\\x1f\\x7f]+$",
                "description": "The monitor the submission is about"
              },
              "command": {
                "type": "string",
                "minLength": 1,
                "maxLength": 500,
                "pattern": "^[^\\x00-\\x1f\\x7f]+$",
                "description": "The command or tool call that failed, such as dalmatian apply --team acme"
              },
              "client": {
                "type": "string",
                "minLength": 1,
                "maxLength": 64,
                "pattern": "^[^\\x00-\\x1f\\x7f]+$",
                "description": "What sent it, such as dalmatian-cli/0.1.0 or claude-app"
              }
            }
          }
        }
      },
      "Feedback": {
        "type": "object",
        "required": [
          "id",
          "type",
          "created_at"
        ],
        "additionalProperties": false,
        "properties": {
          "id": {
            "type": "string",
            "description": "Reference for the submission"
          },
          "type": {
            "enum": [
              "feedback",
              "bug",
              "feature",
              "gap"
            ]
          },
          "created_at": {
            "type": "string",
            "description": "ISO 8601 UTC"
          }
        }
      },
      "ChannelTest": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "monitor": {
            "type": "string",
            "minLength": 1,
            "maxLength": 256,
            "description": "A monitor that alerts this channel, named in the message"
          }
        }
      },
      "ChannelTestResult": {
        "type": "object",
        "required": [
          "delivered"
        ],
        "additionalProperties": false,
        "properties": {
          "delivered": {
            "type": "boolean",
            "description": "The channel's destination accepted the test alert"
          },
          "error": {
            "type": "string",
            "description": "When delivered is false: why, as the destination answered, such as \"discord POST 404 code 10015\" (the webhook was deleted), \"slack 404 no_service\", \"webhook 429\" or \"webhook request failed (TimeoutError)\". Never the channel's URL."
          }
        },
        "if": {
          "properties": {
            "delivered": {
              "const": false
            }
          }
        },
        "then": {
          "required": [
            "error"
          ]
        },
        "else": {
          "not": {
            "required": [
              "error"
            ]
          }
        }
      },
      "TokenCreate": {
        "type": "object",
        "required": [
          "name"
        ],
        "additionalProperties": false,
        "properties": {
          "name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "pattern": "^[!-~](?:[ -~]*[!-~])?$",
            "description": "Printable ASCII; no leading or trailing space"
          },
          "expires_in_days": {
            "type": "integer",
            "minimum": 1,
            "maximum": 365,
            "description": "Default 90"
          }
        }
      },
      "Token": {
        "type": "object",
        "required": [
          "id",
          "name",
          "created_by",
          "created_at",
          "expires_at"
        ],
        "additionalProperties": false,
        "properties": {
          "id": {
            "type": "string"
          },
          "name": {
            "type": "string"
          },
          "created_by": {
            "type": "string",
            "description": "The user id of the person who issued the token"
          },
          "created_at": {
            "type": "string",
            "description": "ISO 8601 UTC"
          },
          "expires_at": {
            "type": "string",
            "description": "ISO 8601 UTC"
          }
        }
      },
      "TokenIssued": {
        "type": "object",
        "required": [
          "id",
          "name",
          "created_by",
          "created_at",
          "expires_at",
          "token"
        ],
        "additionalProperties": false,
        "properties": {
          "id": {
            "type": "string"
          },
          "name": {
            "type": "string"
          },
          "created_by": {
            "type": "string"
          },
          "created_at": {
            "type": "string",
            "description": "ISO 8601 UTC"
          },
          "expires_at": {
            "type": "string",
            "description": "ISO 8601 UTC"
          },
          "token": {
            "type": "string",
            "description": "The bearer value, lkt_<id>_<secret>; returned only here"
          }
        }
      },
      "Tokens": {
        "type": "object",
        "required": [
          "tokens"
        ],
        "additionalProperties": false,
        "properties": {
          "tokens": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/Token"
            }
          }
        }
      },
      "MonitorSet": {
        "type": "object",
        "required": [
          "team",
          "revision",
          "monitors"
        ],
        "additionalProperties": false,
        "properties": {
          "team": {
            "type": "string"
          },
          "revision": {
            "type": "integer",
            "minimum": 0
          },
          "monitors": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/Monitor"
            }
          }
        }
      },
      "PlanRequest": {
        "type": "object",
        "required": [
          "base_revision",
          "monitors",
          "lookback"
        ],
        "properties": {
          "base_revision": {
            "type": "integer",
            "minimum": 0
          },
          "monitors": {
            "type": "array",
            "items": {
              "type": "object"
            }
          },
          "lookback": {
            "type": "string"
          }
        }
      },
      "ApplyRequest": {
        "type": "object",
        "required": [
          "plan_id",
          "monitors",
          "prune"
        ],
        "properties": {
          "plan_id": {
            "type": "string"
          },
          "monitors": {
            "type": "array",
            "items": {
              "type": "object"
            }
          },
          "prune": {
            "type": "boolean"
          }
        }
      },
      "PlanResult": {
        "type": "object",
        "required": [
          "plan_id",
          "base_revision",
          "changes",
          "unchanged",
          "backtest",
          "usage",
          "fits"
        ],
        "additionalProperties": false,
        "properties": {
          "plan_id": {
            "type": "string",
            "minLength": 1
          },
          "base_revision": {
            "type": "integer",
            "minimum": 0
          },
          "changes": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "action",
                "name"
              ],
              "additionalProperties": false,
              "properties": {
                "action": {
                  "enum": [
                    "create",
                    "update",
                    "delete"
                  ]
                },
                "name": {
                  "type": "string"
                },
                "fields": {
                  "type": "array",
                  "items": {
                    "type": "string"
                  }
                }
              }
            }
          },
          "unchanged": {
            "type": "integer",
            "minimum": 0
          },
          "backtest": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "name",
                "supported",
                "matches",
                "samples"
              ],
              "additionalProperties": false,
              "properties": {
                "name": {
                  "type": "string"
                },
                "supported": {
                  "type": "boolean"
                },
                "matches": {
                  "type": [
                    "integer",
                    "null"
                  ],
                  "minimum": 0
                },
                "samples": {
                  "type": "array",
                  "items": {
                    "type": "string"
                  }
                }
              }
            }
          },
          "usage": {
            "type": "object",
            "required": [
              "monitors"
            ],
            "additionalProperties": false,
            "properties": {
              "monitors": {
                "type": "object",
                "required": [
                  "current",
                  "after",
                  "limit"
                ],
                "additionalProperties": false,
                "properties": {
                  "current": {
                    "type": "integer",
                    "minimum": 0
                  },
                  "after": {
                    "type": "integer",
                    "minimum": 0
                  },
                  "limit": {
                    "type": [
                      "integer",
                      "null"
                    ],
                    "minimum": 0
                  }
                }
              }
            }
          },
          "fits": {
            "type": "boolean"
          }
        }
      },
      "Status": {
        "type": "object",
        "required": [
          "revision",
          "monitors"
        ],
        "additionalProperties": false,
        "properties": {
          "revision": {
            "type": "integer",
            "minimum": 0
          },
          "engine": {
            "type": "object",
            "required": [
              "state",
              "stale_after_seconds",
              "networks"
            ],
            "additionalProperties": false,
            "properties": {
              "state": {
                "enum": [
                  "live",
                  "stale",
                  "unknown"
                ]
              },
              "stale_after_seconds": {
                "type": "integer",
                "minimum": 1
              },
              "networks": {
                "type": "array",
                "items": {
                  "type": "object",
                  "required": [
                    "name",
                    "state",
                    "last_block",
                    "last_block_at",
                    "written_at",
                    "rules_version"
                  ],
                  "additionalProperties": false,
                  "properties": {
                    "name": {
                      "type": "string"
                    },
                    "state": {
                      "enum": [
                        "watching",
                        "not_running",
                        "unknown"
                      ]
                    },
                    "reason": {
                      "type": "string"
                    },
                    "last_block": {
                      "type": [
                        "integer",
                        "null"
                      ],
                      "minimum": 0
                    },
                    "last_block_at": {
                      "type": [
                        "string",
                        "null"
                      ]
                    },
                    "written_at": {
                      "type": [
                        "string",
                        "null"
                      ]
                    },
                    "rules_version": {
                      "type": [
                        "string",
                        "null"
                      ]
                    }
                  }
                }
              }
            }
          },
          "monitors": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "name",
                "enabled",
                "state",
                "last_alert_at",
                "alerts_24h"
              ],
              "additionalProperties": false,
              "properties": {
                "name": {
                  "type": "string"
                },
                "enabled": {
                  "type": "boolean"
                },
                "state": {
                  "enum": [
                    "active",
                    "paused",
                    "pending",
                    "not_running"
                  ]
                },
                "reason": {
                  "type": "string"
                },
                "compiled_at": {
                  "type": [
                    "string",
                    "null"
                  ]
                },
                "last_alert_at": {
                  "type": [
                    "string",
                    "null"
                  ]
                },
                "alerts_24h": {
                  "type": "integer",
                  "minimum": 0
                }
              }
            }
          }
        }
      },
      "Alerts": {
        "type": "object",
        "required": [
          "alerts"
        ],
        "additionalProperties": false,
        "properties": {
          "alerts": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "id",
                "monitor",
                "severity",
                "at",
                "network",
                "tx_hash",
                "summary"
              ],
              "additionalProperties": false,
              "properties": {
                "id": {
                  "type": "string"
                },
                "monitor": {
                  "type": "string"
                },
                "severity": {
                  "enum": [
                    "INFO",
                    "HIGH",
                    "CRITICAL"
                  ]
                },
                "at": {
                  "type": "string"
                },
                "network": {
                  "type": "string"
                },
                "tx_hash": {
                  "type": "string"
                },
                "summary": {
                  "type": "string"
                }
              }
            }
          }
        }
      },
      "Error": {
        "type": "object",
        "required": [
          "error"
        ],
        "additionalProperties": false,
        "properties": {
          "error": {
            "type": "object",
            "required": [
              "code",
              "message"
            ],
            "additionalProperties": false,
            "properties": {
              "code": {
                "enum": [
                  "internal",
                  "unauthorized",
                  "not_found",
                  "stale_revision",
                  "plan_required",
                  "prune_required",
                  "validation_failed",
                  "unsupported_network",
                  "quota_exceeded",
                  "already_subscribed",
                  "upgrade_in_progress",
                  "forbidden",
                  "team_not_empty",
                  "rate_limited",
                  "confirmation_required",
                  "last_owner",
                  "subscription_active"
                ]
              },
              "message": {
                "type": "string"
              },
              "details": {
                "type": "object",
                "description": "Depends on the code. quota_exceeded carries limit, and after for monitors, unsupported_network carries network, upgrade_in_progress carries upgrade_id and state when an attempt is named, rate_limited from sign-up carries reason, and rate_limited from a channel test alert carries no details.",
                "properties": {
                  "errors": {
                    "description": "validation_failed, one entry per problem; monitor is the name, or its position as \"#0\" when it has none.",
                    "type": "array",
                    "items": {
                      "type": "object",
                      "required": [
                        "monitor",
                        "field",
                        "message"
                      ],
                      "properties": {
                        "monitor": {
                          "type": "string"
                        },
                        "field": {
                          "type": "string"
                        },
                        "message": {
                          "type": "string"
                        }
                      }
                    }
                  },
                  "current_revision": {
                    "description": "stale_revision; and internal from monitor apply, the stored revision whose compile trigger was not confirmed queued",
                    "type": "integer",
                    "minimum": 0
                  },
                  "names": {
                    "description": "prune_required, the monitors that would be deleted",
                    "type": "array",
                    "items": {
                      "type": "string"
                    }
                  },
                  "upgrade_id": {
                    "description": "upgrade_in_progress, the attempt in progress",
                    "type": "string"
                  },
                  "state": {
                    "description": "upgrade_in_progress, that attempt's state",
                    "$ref": "#/components/schemas/UpgradeState"
                  },
                  "reason": {
                    "description": "rate_limited from sign-up, the limit that refused it: ip (the address's sign-ups for this window, 3 per UTC day on the hosted service, or the request has no source address) or cap (the total of open unclaimed teams, or sign-up is closed)",
                    "enum": [
                      "ip",
                      "cap"
                    ]
                  },
                  "teams": {
                    "description": "last_owner, team_not_empty and subscription_active from DELETE /v1/me, and subscription_active from DELETE /v1/teams/{team}, the slugs of the teams that refuse it",
                    "type": "array",
                    "items": {
                      "type": "string"
                    }
                  }
                }
              }
            }
          }
        }
      },
      "OAuthMetadata": {
        "type": "object",
        "required": [
          "issuer",
          "device_authorization_endpoint",
          "token_endpoint"
        ],
        "additionalProperties": false,
        "properties": {
          "issuer": {
            "type": "string",
            "description": "This API's URL; the endpoints below are the identity provider's"
          },
          "device_authorization_endpoint": {
            "type": "string"
          },
          "token_endpoint": {
            "type": "string"
          },
          "client_id": {
            "type": "string",
            "description": "The OAuth client id a public client sends to the device authorization and token endpoints above. Not a secret: the client authenticates with no secret (token_endpoint_auth_methods_supported is [\"none\"]). An extension field; RFC 8414 defines none for it. Absent when the deployment configures no client id, and a client then needs its own."
          },
          "response_types_supported": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "grant_types_supported": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "token_endpoint_auth_methods_supported": {
            "type": "array",
            "items": {
              "type": "string"
            }
          }
        }
      },
      "Me": {
        "type": "object",
        "required": [
          "user",
          "teams"
        ],
        "additionalProperties": false,
        "properties": {
          "user": {
            "type": "object",
            "required": [
              "id",
              "email"
            ],
            "additionalProperties": false,
            "properties": {
              "id": {
                "type": "string"
              },
              "email": {
                "type": "string"
              }
            }
          },
          "teams": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/TeamSummary"
            }
          }
        }
      },
      "Role": {
        "description": "owner renames and deletes the team, manages members and invites, and manages billing; member does everything else.",
        "enum": [
          "owner",
          "member"
        ]
      },
      "TeamSummary": {
        "type": "object",
        "required": [
          "slug",
          "name",
          "plan",
          "monitors",
          "role"
        ],
        "additionalProperties": false,
        "properties": {
          "slug": {
            "type": "string"
          },
          "name": {
            "type": "string"
          },
          "plan": {
            "type": "string"
          },
          "monitors": {
            "type": "object",
            "required": [
              "current",
              "limit"
            ],
            "additionalProperties": false,
            "properties": {
              "current": {
                "type": "integer",
                "minimum": 0
              },
              "limit": {
                "type": [
                  "integer",
                  "null"
                ],
                "minimum": 0
              }
            }
          },
          "role": {
            "$ref": "#/components/schemas/Role",
            "description": "The caller's role in the team; a team token is a member"
          },
          "claim_by": {
            "type": "string",
            "description": "ISO 8601 timestamp. Present only on an unclaimed team; monitors stop after this time"
          },
          "delete_at": {
            "type": "string",
            "description": "ISO 8601 timestamp. Present only on an unclaimed team; the team is deleted at this time"
          },
          "signup_token": {
            "type": "object",
            "required": [
              "revoked",
              "next"
            ],
            "additionalProperties": false,
            "description": "Present only in the answer to a claim. What became of the token from sign-up",
            "properties": {
              "revoked": {
                "const": true,
                "description": "The claim cancelled the token; a request with it answers 401"
              },
              "next": {
                "type": "string",
                "description": "What to use instead, for the agent that sent the claim"
              }
            }
          }
        }
      },
      "SignupResult": {
        "type": "object",
        "required": [
          "team",
          "token"
        ],
        "additionalProperties": false,
        "properties": {
          "team": {
            "$ref": "#/components/schemas/TeamSummary"
          },
          "token": {
            "type": "string",
            "description": "The team token; no other call returns it. It works until the team is claimed or deleted, 90 days at most"
          }
        }
      },
      "TeamCreate": {
        "type": "object",
        "required": [
          "name"
        ],
        "additionalProperties": false,
        "properties": {
          "name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "description": "1 to 64 printable characters, no leading or trailing space"
          },
          "slug": {
            "type": "string",
            "pattern": "^[a-z0-9][a-z0-9-]*$",
            "maxLength": 64,
            "description": "Derived from the name when omitted. The u- prefix is reserved for personal teams, and a- followed by exactly 32 lowercase hex characters for unclaimed teams."
          }
        }
      },
      "TeamUpdate": {
        "type": "object",
        "required": [
          "name"
        ],
        "additionalProperties": false,
        "properties": {
          "name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64
          }
        }
      },
      "Member": {
        "type": "object",
        "required": [
          "principal",
          "kind",
          "role",
          "label",
          "added_at"
        ],
        "additionalProperties": false,
        "properties": {
          "principal": {
            "type": "string",
            "description": "user:<user id> or org:<organization id>"
          },
          "kind": {
            "enum": [
              "user",
              "org"
            ]
          },
          "role": {
            "$ref": "#/components/schemas/Role"
          },
          "label": {
            "type": [
              "string",
              "null"
            ],
            "description": "The invite's label, such as the email the owner typed; null when none was given"
          },
          "added_at": {
            "type": [
              "string",
              "null"
            ],
            "description": "ISO 8601 UTC; null for a member added before team management"
          }
        }
      },
      "Members": {
        "type": "object",
        "required": [
          "members"
        ],
        "additionalProperties": false,
        "properties": {
          "members": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/Member"
            }
          }
        }
      },
      "MemberUpdate": {
        "type": "object",
        "required": [
          "role"
        ],
        "additionalProperties": false,
        "properties": {
          "role": {
            "$ref": "#/components/schemas/Role"
          }
        }
      },
      "InviteCreate": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "role": {
            "$ref": "#/components/schemas/Role",
            "description": "Defaults to member"
          },
          "label": {
            "type": "string",
            "minLength": 1,
            "maxLength": 128,
            "description": "A note shown on the member once redeemed, such as the invitee's email"
          }
        }
      },
      "Invite": {
        "type": "object",
        "required": [
          "id",
          "role",
          "label",
          "created_by",
          "created_at",
          "expires_at"
        ],
        "additionalProperties": false,
        "properties": {
          "id": {
            "type": "string"
          },
          "role": {
            "$ref": "#/components/schemas/Role"
          },
          "label": {
            "type": [
              "string",
              "null"
            ]
          },
          "created_by": {
            "type": "string",
            "description": "The user id of the owner who created the invite"
          },
          "created_at": {
            "type": "string",
            "description": "ISO 8601 UTC"
          },
          "expires_at": {
            "type": "string",
            "description": "ISO 8601 UTC"
          }
        }
      },
      "InviteIssued": {
        "type": "object",
        "required": [
          "id",
          "role",
          "label",
          "created_by",
          "created_at",
          "expires_at",
          "code"
        ],
        "additionalProperties": false,
        "properties": {
          "id": {
            "type": "string"
          },
          "role": {
            "$ref": "#/components/schemas/Role"
          },
          "label": {
            "type": [
              "string",
              "null"
            ]
          },
          "created_by": {
            "type": "string"
          },
          "created_at": {
            "type": "string",
            "description": "ISO 8601 UTC"
          },
          "expires_at": {
            "type": "string",
            "description": "ISO 8601 UTC"
          },
          "code": {
            "type": "string",
            "description": "The one-time code, lki_<id>_<secret>, returned only here. The secret is 32 cryptographically random bytes (base64url); the id alone grants nothing. The server stores only a hash of the secret and never logs the code."
          }
        }
      },
      "Invites": {
        "type": "object",
        "required": [
          "invites"
        ],
        "additionalProperties": false,
        "properties": {
          "invites": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/Invite"
            }
          }
        }
      },
      "InviteAccept": {
        "type": "object",
        "required": [
          "code"
        ],
        "additionalProperties": false,
        "properties": {
          "code": {
            "type": "string",
            "minLength": 1
          }
        }
      },
      "Schema": {
        "type": "object",
        "required": [
          "version",
          "fields",
          "networks",
          "severities",
          "channel_types",
          "checks"
        ],
        "additionalProperties": false,
        "properties": {
          "version": {
            "const": 1
          },
          "fields": {
            "type": "object",
            "additionalProperties": {
              "type": "string"
            }
          },
          "networks": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "severities": {
            "type": "array",
            "items": {
              "enum": [
                "INFO",
                "HIGH",
                "CRITICAL"
              ]
            }
          },
          "channel_types": {
            "type": "array",
            "items": {
              "enum": [
                "discord",
                "slack",
                "webhook"
              ]
            }
          },
          "checks": {
            "type": "object",
            "additionalProperties": {
              "type": "object",
              "additionalProperties": {
                "type": "string"
              }
            }
          }
        }
      },
      "Channel": {
        "type": "object",
        "required": [
          "name",
          "type"
        ],
        "additionalProperties": false,
        "properties": {
          "name": {
            "type": "string",
            "minLength": 1
          },
          "type": {
            "enum": [
              "discord",
              "slack",
              "webhook"
            ]
          }
        }
      },
      "ChannelCreated": {
        "type": "object",
        "required": [
          "name",
          "type"
        ],
        "additionalProperties": false,
        "properties": {
          "name": {
            "type": "string",
            "minLength": 1
          },
          "type": {
            "enum": [
              "discord",
              "slack",
              "webhook"
            ]
          },
          "signing_key": {
            "type": "string",
            "pattern": "^dwk_[A-Za-z0-9_-]{43}$",
            "description": "Only for a webhook channel, and only in this response. Every delivery carries x-dalmatian-timestamp (Unix seconds) and x-dalmatian-signature, \"v1=\" and the hex HMAC-SHA256, keyed with this whole string, of the timestamp, a full stop and the raw request body."
          }
        }
      },
      "ChannelCreate": {
        "type": "object",
        "required": [
          "name",
          "type",
          "secret"
        ],
        "additionalProperties": false,
        "properties": {
          "name": {
            "type": "string",
            "minLength": 1
          },
          "type": {
            "enum": [
              "discord",
              "slack",
              "webhook"
            ]
          },
          "secret": {
            "type": "string",
            "minLength": 1
          }
        }
      },
      "Channels": {
        "type": "object",
        "required": [
          "channels"
        ],
        "additionalProperties": false,
        "properties": {
          "channels": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/Channel"
            }
          }
        }
      },
      "Check": {
        "oneOf": [
          {
            "type": "object",
            "required": [
              "type",
              "window_seconds",
              "threshold"
            ],
            "additionalProperties": false,
            "properties": {
              "type": {
                "const": "frequency"
              },
              "window_seconds": {
                "type": "integer",
                "exclusiveMinimum": 0
              },
              "threshold": {
                "type": "integer",
                "exclusiveMinimum": 0
              }
            }
          },
          {
            "type": "object",
            "required": [
              "type",
              "direction",
              "limit",
              "decimals",
              "window_seconds"
            ],
            "additionalProperties": false,
            "properties": {
              "type": {
                "const": "rate_limit"
              },
              "direction": {
                "enum": [
                  "mint",
                  "burn"
                ]
              },
              "limit": {
                "type": "string",
                "pattern": "^[0-9]+(\\.[0-9]+)?$"
              },
              "decimals": {
                "type": "integer",
                "minimum": 0
              },
              "window_seconds": {
                "type": "integer",
                "exclusiveMinimum": 0
              }
            }
          },
          {
            "type": "object",
            "required": [
              "type",
              "percent",
              "window_seconds",
              "decimals"
            ],
            "additionalProperties": false,
            "properties": {
              "type": {
                "const": "supply_change"
              },
              "percent": {
                "type": "number",
                "exclusiveMinimum": 0
              },
              "window_seconds": {
                "type": "integer",
                "exclusiveMinimum": 0
              },
              "decimals": {
                "type": "integer",
                "minimum": 0
              }
            }
          },
          {
            "type": "object",
            "required": [
              "type",
              "percent",
              "window_seconds",
              "decimals"
            ],
            "additionalProperties": false,
            "properties": {
              "type": {
                "const": "oracle_change"
              },
              "percent": {
                "type": "number",
                "exclusiveMinimum": 0
              },
              "window_seconds": {
                "type": "integer",
                "exclusiveMinimum": 0
              },
              "decimals": {
                "type": "integer",
                "minimum": 0
              }
            }
          },
          {
            "type": "object",
            "required": [
              "type",
              "pool",
              "token0_decimals",
              "token1_decimals",
              "warn_band",
              "critical_band",
              "feeds"
            ],
            "additionalProperties": false,
            "properties": {
              "type": {
                "const": "depeg"
              },
              "pool": {
                "type": "string"
              },
              "token0_decimals": {
                "type": "integer",
                "minimum": 0
              },
              "token1_decimals": {
                "type": "integer",
                "minimum": 0
              },
              "warn_band": {
                "type": "array",
                "prefixItems": [
                  {
                    "type": "number"
                  },
                  {
                    "type": "number"
                  }
                ],
                "minItems": 2,
                "maxItems": 2
              },
              "critical_band": {
                "type": "array",
                "prefixItems": [
                  {
                    "type": "number"
                  },
                  {
                    "type": "number"
                  }
                ],
                "minItems": 2,
                "maxItems": 2
              },
              "feeds": {
                "type": "array",
                "prefixItems": [
                  {
                    "type": "string"
                  },
                  {
                    "type": "string"
                  }
                ],
                "minItems": 2,
                "maxItems": 2
              }
            }
          },
          {
            "type": "object",
            "required": [
              "type",
              "holder",
              "decimals",
              "min"
            ],
            "additionalProperties": false,
            "properties": {
              "type": {
                "const": "balance_below"
              },
              "holder": {
                "type": "string"
              },
              "decimals": {
                "type": "integer",
                "minimum": 0
              },
              "min": {
                "type": "string",
                "pattern": "^[0-9]+(\\.[0-9]+)?$"
              }
            }
          },
          {
            "type": "object",
            "required": [
              "type",
              "holder",
              "decimals",
              "reserve",
              "reserve_function",
              "reserve_decimals",
              "ratio"
            ],
            "additionalProperties": false,
            "properties": {
              "type": {
                "const": "reserve_below"
              },
              "holder": {
                "type": "string"
              },
              "decimals": {
                "type": "integer",
                "minimum": 0
              },
              "reserve": {
                "type": "string"
              },
              "reserve_function": {
                "type": "string",
                "pattern": "^[A-Za-z_$][A-Za-z0-9_$]*\\(\\)$"
              },
              "reserve_decimals": {
                "type": "integer",
                "minimum": 0
              },
              "ratio": {
                "type": "number",
                "exclusiveMinimum": 0
              }
            }
          },
          {
            "type": "object",
            "required": [
              "type"
            ],
            "additionalProperties": false,
            "properties": {
              "type": {
                "const": "eoa_approval"
              }
            }
          }
        ]
      },
      "Monitor": {
        "type": "object",
        "description": "Fires when the transaction condition holds and any listed event or function matches. At least one of events, functions and transaction is set. functions match only a transaction sent straight to the contract; a call made through another contract is not seen.",
        "required": [
          "name",
          "network",
          "expression",
          "severity",
          "channels",
          "enabled"
        ],
        "oneOf": [
          {
            "required": [
              "address"
            ]
          },
          {
            "required": [
              "addresses"
            ]
          }
        ],
        "additionalProperties": false,
        "properties": {
          "name": {
            "type": "string"
          },
          "network": {
            "type": "string"
          },
          "address": {
            "type": "string"
          },
          "addresses": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "minItems": 2,
            "maxItems": 20,
            "uniqueItems": true
          },
          "events": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "minItems": 1
          },
          "functions": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "minItems": 1
          },
          "transaction": {
            "type": "object",
            "required": [
              "status",
              "expression"
            ],
            "additionalProperties": false,
            "properties": {
              "status": {
                "enum": [
                  "any",
                  "success",
                  "failure"
                ]
              },
              "expression": {
                "type": [
                  "string",
                  "null"
                ]
              }
            }
          },
          "expression": {
            "type": [
              "string",
              "null"
            ]
          },
          "check": {
            "$ref": "#/components/schemas/Check"
          },
          "severity": {
            "enum": [
              "INFO",
              "HIGH",
              "CRITICAL"
            ]
          },
          "channels": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "enabled": {
            "type": "boolean"
          },
          "reason": {
            "type": "string",
            "minLength": 1,
            "maxLength": 300,
            "description": "Why the monitor exists, in one line. Every alert from the monitor shows it."
          }
        }
      }
    }
  }
};
