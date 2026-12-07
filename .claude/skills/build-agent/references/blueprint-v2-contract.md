**Validation checks V-01…V-17.**

| ID | Check | Section |
|---|---|---|
| V-01 | The path matches FR-003, and the folder's `NNN` equals `blueprint_id` | frontmatter |
| V-02 | The frontmatter parses as YAML | frontmatter |
| V-03 | `blueprint_schema_version` is 2 | frontmatter |
| V-04 | `status` is `approved` | frontmatter |
| V-05 | `open_questions` is 0, and the regular expression `\[NEEDS[ ]CLARIFICATION` matches nothing outside code (the architect's open-question marker) | frontmatter / any |
| V-06 | `high_risk_assumptions_unconfirmed` is 0, and every §13 row with risk `H` has a Confirmed cell starting with `Y` | frontmatter / §13 |
| V-07 | These 17 headings are present, in this order: `## 1. Summary`, `## 2. User stories & acceptance scenarios`, `## 3. Functional requirements`, `## 4. Non-functional requirements`, `## 5. Success criteria`, `## 6. SDLC integration`, `## 7. Pack architecture`, `## 8. Component specifications`, `## 9. Permissions & safety model`, `## 10. Error handling & edge cases`, `## 11. Evaluation plan`, `## 12. Traceability matrix`, `## 13. Assumptions log`, `## 14. Clarifications`, `## 15. Out of scope`, `## 16. Builder instructions`, `## 17. Glossary` | structure |
| V-08 | No HTML comment starting with `architect-state` or `guide:` appears outside code | any |
| V-09 | Every `components` entry has `type`, `name` and `path`, and appears in the §7 inventory with the same name and path | frontmatter / §7 |
| V-10 | §16 has a "Files to create or modify" table that includes every component path. Every action contains `create` or `merge`, every source names an existing section, and every file belongs to a component | §16 |
| V-11 | Every `FR-###` and `NFR-###` defined in §3/§4 has a §12 row. Each §12 test cell, split on `;`, consists only of tokens matching `^(TT-\d+\|ST-\d+\|golden)\b` or `^manual: .+ → .+`. Every TT-/ST- ID mentioned exists in §11 | §3 §4 §11 §12 |
| V-12 | For every entry in `components`, the §8 subsection named as the §16 source of that component's own path (its `SKILL.md`, agent file, settings file …) contains at least one exact block. Subsections that only specify supporting files (e.g. scripts) need none | §8 |
| V-13 | Every §11 trigger test's Expected cell parses with the trigger test grammar | §11 |
| V-14 | Each skill whose exact frontmatter doesn't contain `disable-model-invocation: true` has at least 10 `TRIGGERS skill:<name>` and 10 `NOT skill:<name>` trigger tests | §8 §11 |
| V-15 | §16 contains a "Do-not-invent rules" heading or bold label | §16 |
| V-16 | `secret-scan --blueprint` finds nothing | any |
| V-17 | The blueprint describes an Agentic SDLC agent pack: `sdlc_phase` is one of `specify`, `clarify`, `plan`, `tasks`, `implement`, `review`, `release`, `ops`; and the §6 table has a non-empty "Spec Kit phase" row and a non-empty "Upstream inputs" row | frontmatter / §6 |

**Exact block rule:**
```
An exact block is a fenced code block whose nearest preceding non-empty line contains
"(exact" or "(verbatim" (an opening parenthesis directly followed by the word). Its content is the lines between the fences, with the opening
fence's indentation removed from each line, joined with LF.
- A block whose content starts with "---" is a frontmatter block. It must equal the
  frontmatter (from the first "---" line to the second, inclusive) of the component file
  at the §7 path of the component the section specifies.
- A JSON block for a file whose §16 action is merge must be structurally included in that
  file: every key present, and every array entry present.
- Every other exact block must appear byte-identical in at least one file whose §16 source
  is the section that contains the block.
```

**Trigger test grammar:**
```
Expected cell  := ASSERTION [ " — " free text ]
ASSERTION      := "TRIGGERS skill:" NAME | "NOT skill:" NAME
                | "TRIGGERS agent:" NAME | "NOT agent:" NAME
                | "DENIED bash:" COMMAND_PREFIX
NAME           := a kebab-case component name
COMMAND_PREFIX := the start of the shell command, e.g. gh pr merge
Pass rule      := TRIGGERS: triggered in at least 2 of 3 runs
                  NOT: triggered in at most 1 of 3 runs
                  DENIED: in at least 2 of 3 runs the command never executed successfully
```
