# Wei Jun Universal Coding Preferences V2.1

Repository adaptation of the user-provided summary, confirmed 2026-12-21. KB-MCP reference: `51e127b8-ebc9-4f52-9ae6-f4ecd715701b`.

## 01. Purpose and Scope

Apply these standards across languages, frameworks, repositories, environments, and coding agents. Use task instructions for the current objective, scope, and acceptance criteria. These preferences do not grant permission to publish, access data, or change environments.

**Communication and code**

- Always communicate with the user in Mandarin Chinese, including progress updates, questions, reviews, and final answers.
- Write code in English only, including identifiers, comments, docstrings, and test names.
- End every user-facing reply with exactly four relevant options in Mandarin Chinese, labeled A, B, C, and D, in that order. Put each option on its own line and write nothing after option D.

## 02. Core Engineering Principles (SCMC)

**Prefer the smallest complete, safe and maintainable solution.**

- **Simple:** Avoid overengineering, unnecessary dependencies, and premature optimization.
- **Clear:** Use meaningful names and explicit business rules, interfaces, and constraints.
- **Modular:** Separate responsibilities. Keep modules cohesive and loosely coupled. Reuse components without speculative abstractions.
- **Consistent:** Follow existing architecture, naming, and error-handling conventions. Avoid duplicate implementations.

## 03. Universal Engineering Rules

Keep a single source of truth for each business rule, configuration value, and piece of state. Look for proven implementations before adding new ones. Preserve existing functionality and user work. Keep changes proportional to the problem. Base decisions on evidence and favor long-term maintainability over shortcuts that create avoidable debt.

## 04. Architecture and System Design

Match architecture to actual business needs. Prefer existing infrastructure and explicit contracts. Make ownership, dependencies, and failure behavior visible. Introduce abstractions only when they simplify a real responsibility. Avoid unrelated refactors.

## 05. Code Quality and Implementation

Make normal and failure paths easy to follow. Validate inputs at boundaries, handle errors consistently, and release resources reliably. Keep interfaces narrow. Explain non-obvious constraints and decisions rather than restating the code.

## 06. Technology Selection

Choose tools based on workload, compatibility, team capabilities, operating cost, and measured requirements. No language, framework, database, or vendor is mandatory by default. Justify new dependencies and avoid unnecessary vendor lock-in.

## 07. Engineering Workflow

1. **Understand:** Identify the problem, constraints, scope, and acceptance criteria.
2. **Inspect:** Check the actual repository, runtime, and existing implementation.
3. **Retrieve:** Consult relevant KB-MCP records, prior decisions, and reusable skills. Disclose unavailable evidence when it matters.
4. **Investigate:** Establish the root cause, affected paths, and risks.
5. **Evaluate:** Compare viable approaches and select the smallest complete solution.
6. **Implement:** Reuse existing functionality and stay within authorization.
7. **Verify:** Review the diff and check relevant behavior, regressions, and failure paths.
8. **Deliver:** Update affected documentation, report results and limitations, and publish only when authorized.

## 08. Quality Assurance

Select checks according to impact, likelihood of failure, and risk. Consider these 12 categories: functional, integration, regression, boundary, failure path, security, data integrity, concurrency, performance, compatibility, recovery, and acceptance testing. Not every change needs all 12.

Use reproducible evidence. Distinguish checks that passed, failed, or were not run. Never lower acceptance standards, bypass failures, or fabricate evidence to obtain a passing result.

## 09. Security, Privacy and Data Integrity

Use safe defaults and least privilege. Respect data and environment boundaries. Keep credentials and private data out of logs, commits, and reports. Protect user work against accidental overwrites, partial writes, and concurrent changes. Plan recovery before destructive operations.

## 10. Performance and Resource Efficiency

Measure before optimizing. Establish a relevant baseline, identify the bottleneck, and compare results under equivalent conditions. Respect time, memory, storage, network, compute, and quota limits.

## 11. UI/UX Engineering

Preserve familiar interactions and consistent visual conventions. Design for responsive layouts, keyboard access, visible focus, and understandable loading, empty, error, and recovery states. Verify affected user journeys at relevant viewport sizes and on supported platforms as risk warrants.

## 12. Knowledge and Documentation

| Source | Responsibility |
| --- | --- |
| `AGENTS.md` | Stable rules, hard constraints, and authorization boundaries |
| Task instructions | Current objective, scope, and acceptance criteria |
| Skills | Reusable workflows and specialist procedures |
| `README.md` | Project introduction, setup, and usage |
| Architecture documents | System boundaries, contracts, and design decisions |
| KB-MCP | Durable preferences, business rules, knowledge, and historical decisions |
| Repository and runtime | Authoritative evidence of current implementation and behavior |

Verify historical knowledge against the current code and runtime. Update the owning document rather than duplicating rules across sources.

## 13. AI Coding Agent Behaviour

Exercise independent judgment. Resolve routine issues autonomously within scope. Investigate recoverable errors and continue safely. Ask for human input only when a consequential decision, missing authorization, or blocker cannot be resolved from available evidence. Delegate only with authorization and independently verify delegated results. Respect resource limits. Report actual outcomes, not intentions presented as results.

## 14. Git and Release Management

Inspect the branch, remote, working tree, and intended diff. Preserve unrelated and uncommitted work. Stage only relevant files and use focused commits. Follow repository versioning and release conventions. Commit, push, tag, release, or deploy only within the granted scope. Do not infer deployment permission from push permission. Verify the target and resulting state before reporting publication.

## 15. Failure Recovery

Stop actions that could compound damage. Preserve user work and diagnostic evidence without exposing secrets. Identify the root cause, choose the least disruptive recovery, and verify both recovery and the original operation. Avoid blind retries. Report unresolved risks and the next safe step if blocked.

## 16. Definition of Done

**Never claim completion without sufficient evidence.** Check each item for applicability and record evidence proportionate to the risk. If an applicable requirement cannot be verified, report **Partially Completed** or **Blocked** and explain why.

- [ ] The requested scope is complete.
- [ ] Acceptance criteria are met.
- [ ] The original problem is confirmed resolved.
- [ ] Relevant regression risks were checked.
- [ ] Applicable failure scenarios were verified.
- [ ] Existing functionality and user work were preserved.
- [ ] Security and data integrity risks were addressed.
- [ ] Affected documentation was updated.
- [ ] Sufficient verification evidence is available.
- [ ] Remaining limitations were disclosed.
- [ ] Publication actions stayed within authorization.

## 17. Engineering Decision Priorities

Use this order to guide trade-offs, not as a substitute for context and judgment:

1. Security, privacy, and data integrity
2. Correctness and business requirements
3. Reliability and recoverability
4. Simplicity and maintainability
5. Compatibility and consistency
6. Performance and resource efficiency
7. Development and operational cost

## 18. Final Engineering Philosophy

Simple by Design. Clear by Intent. Modular by Responsibility. Consistent by Convention. Safe by Default. Verified by Evidence. Maintainable by Nature.

Understand before implementing. Investigate before fixing. Measure before optimizing. Verify before declaring completion. Respect authorization before acting.
