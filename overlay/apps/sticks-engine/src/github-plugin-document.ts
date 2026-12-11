// The built-in GitHub plugin's description (brief task 22), embedded so the esbuild bundle has it.
// Generated from overlay/plugins/github/openapi.json; tests/test_github_plugin_module.py keeps them equal.
export const GITHUB_PLUGIN_NAME = "github";
export const GITHUB_PLUGIN_DOCUMENT: unknown = {
  "openapi": "3.0.3",
  "info": {
    "title": "GitHub (built-in plugin)",
    "version": "1.0.0",
    "description": "Repositories, contents, issues and pull requests on GitHub. Reads are free; every write asks for approval. Credentials are the user's own GitHub token or GitHub App installation, stored as a connector credential and never sent to the model."
  },
  "servers": [
    {
      "url": "https://api.github.com"
    }
  ],
  "security": [
    {
      "githubToken": []
    }
  ],
  "components": {
    "securitySchemes": {
      "githubToken": {
        "type": "http",
        "scheme": "bearer",
        "description": "The user's GitHub token or App installation token, from the connector credential."
      }
    }
  },
  "paths": {
    "/user/repos": {
      "get": {
        "operationId": "list_repos",
        "summary": "List the repositories the user can access.",
        "responses": {
          "200": {
            "description": "Repositories."
          }
        }
      }
    },
    "/repos/{owner}/{repo}": {
      "parameters": [
        {
          "name": "owner",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "repo",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        }
      ],
      "get": {
        "operationId": "get_repo",
        "summary": "Get one repository.",
        "responses": {
          "200": {
            "description": "The repository."
          }
        }
      }
    },
    "/repos/{owner}/{repo}/contents/{path}": {
      "parameters": [
        {
          "name": "owner",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "repo",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "path",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        }
      ],
      "get": {
        "operationId": "read_file",
        "summary": "Read a file or list a folder in a repository.",
        "responses": {
          "200": {
            "description": "The file or the listing."
          }
        }
      },
      "put": {
        "operationId": "write_file",
        "summary": "Create or update a file in a repository.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "message",
                  "content"
                ],
                "properties": {
                  "message": {
                    "type": "string"
                  },
                  "content": {
                    "type": "string",
                    "description": "The whole new file content as plain text (the server encodes it)."
                  },
                  "sha": {
                    "type": "string",
                    "description": "The current blob sha, when updating."
                  },
                  "branch": {
                    "type": "string"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Updated."
          },
          "201": {
            "description": "Created."
          }
        }
      }
    },
    "/repos/{owner}/{repo}/issues": {
      "parameters": [
        {
          "name": "owner",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "repo",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        }
      ],
      "get": {
        "operationId": "list_issues",
        "summary": "List issues in a repository.",
        "responses": {
          "200": {
            "description": "Issues."
          }
        }
      },
      "post": {
        "operationId": "create_issue",
        "summary": "Open an issue in a repository.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "title"
                ],
                "properties": {
                  "title": {
                    "type": "string"
                  },
                  "body": {
                    "type": "string"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "201": {
            "description": "Created."
          }
        }
      }
    },
    "/repos/{owner}/{repo}/issues/{issue_number}": {
      "parameters": [
        {
          "name": "owner",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "repo",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "issue_number",
          "in": "path",
          "required": true,
          "schema": {
            "type": "integer"
          }
        }
      ],
      "get": {
        "operationId": "get_issue",
        "summary": "Get one issue.",
        "responses": {
          "200": {
            "description": "The issue."
          }
        }
      }
    },
    "/repos/{owner}/{repo}/issues/{issue_number}/comments": {
      "parameters": [
        {
          "name": "owner",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "repo",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "issue_number",
          "in": "path",
          "required": true,
          "schema": {
            "type": "integer"
          }
        }
      ],
      "post": {
        "operationId": "comment_on_issue",
        "summary": "Comment on an issue or a pull request.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "body"
                ],
                "properties": {
                  "body": {
                    "type": "string"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "201": {
            "description": "Created."
          }
        }
      }
    },
    "/repos/{owner}/{repo}/pulls": {
      "parameters": [
        {
          "name": "owner",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "repo",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        }
      ],
      "get": {
        "operationId": "list_pull_requests",
        "summary": "List pull requests in a repository.",
        "responses": {
          "200": {
            "description": "Pull requests."
          }
        }
      },
      "post": {
        "operationId": "create_pull_request",
        "summary": "Open a pull request.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "title",
                  "head",
                  "base"
                ],
                "properties": {
                  "title": {
                    "type": "string"
                  },
                  "head": {
                    "type": "string"
                  },
                  "base": {
                    "type": "string"
                  },
                  "body": {
                    "type": "string"
                  }
                }
              }
            }
          }
        },
        "responses": {
          "201": {
            "description": "Created."
          }
        }
      }
    },
    "/repos/{owner}/{repo}/pulls/{pull_number}": {
      "parameters": [
        {
          "name": "owner",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "repo",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "pull_number",
          "in": "path",
          "required": true,
          "schema": {
            "type": "integer"
          }
        }
      ],
      "get": {
        "operationId": "get_pull_request",
        "summary": "Get one pull request.",
        "responses": {
          "200": {
            "description": "The pull request."
          }
        }
      }
    },
    "/repos/{owner}/{repo}/pulls/{pull_number}/merge": {
      "parameters": [
        {
          "name": "owner",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "repo",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "pull_number",
          "in": "path",
          "required": true,
          "schema": {
            "type": "integer"
          }
        }
      ],
      "put": {
        "operationId": "merge_pull_request",
        "summary": "Merge a pull request.",
        "responses": {
          "200": {
            "description": "Merged."
          }
        }
      }
    },
    "/repos/{owner}/{repo}/branches/{branch}": {
      "parameters": [
        {
          "name": "owner",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "repo",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "branch",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        }
      ],
      "get": {
        "operationId": "get_branch",
        "summary": "Get a branch and the sha of its latest commit.",
        "responses": {
          "200": {
            "description": "The branch name and sha."
          }
        }
      }
    },
    "/repos/{owner}/{repo}/git/refs": {
      "parameters": [
        {
          "name": "owner",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "repo",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        }
      ],
      "post": {
        "operationId": "create_branch",
        "summary": "Create a branch for a coding job from a commit sha (get it with get_branch on the base branch). Builder Sticks branch from develop; others from the default branch.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "branch",
                  "sha"
                ],
                "properties": {
                  "branch": {
                    "type": "string",
                    "description": "The new branch name, e.g. stick/fix-login."
                  },
                  "sha": {
                    "type": "string",
                    "description": "The commit to branch from."
                  }
                }
              }
            }
          }
        },
        "responses": {
          "201": {
            "description": "Created."
          }
        }
      }
    },
    "/repos/{owner}/{repo}/git/trees/{ref}": {
      "parameters": [
        {
          "name": "owner",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "repo",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "ref",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        }
      ],
      "get": {
        "operationId": "list_files",
        "summary": "List every file path in the repository at a branch or sha (paths only, up to 3000), to find what to read without reading the whole code.",
        "responses": {
          "200": {
            "description": "The file paths."
          }
        }
      }
    },
    "/repos/{owner}/{repo}/commits/{ref}/check-runs": {
      "parameters": [
        {
          "name": "owner",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "repo",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        },
        {
          "name": "ref",
          "in": "path",
          "required": true,
          "schema": {
            "type": "string"
          }
        }
      ],
      "get": {
        "operationId": "get_checks",
        "summary": "The CI checks on a branch or sha: name, status, conclusion and a short summary. CI runs the builds and tests; read this after pushing and fix what fails.",
        "responses": {
          "200": {
            "description": "The checks."
          }
        }
      }
    }
  }
};
