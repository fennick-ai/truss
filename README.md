# Truss

A bridge-building game where the physics is the real thing: pin-jointed trusses solved by the **direct stiffness method**.

- Every member is a two-force bar. Tension up to `fy·A`; compression up to `min(fy·A, π²EI/L²)` — long slim struts **buckle** (Euler) long before they crush.
- Cables are tension-only: solved by iterating the active set until slack cables drop out.
- The truck is a two-axle moving load apportioned onto the roadway nodes; the solver sweeps it across at 0.25 m steps and records every member's peak utilisation.
- Mechanisms (a square without a diagonal) are detected as singular pivots and the offending joint is flagged.
- Failures collapse with a Verlet rope-and-bar simulation.

`sim.js` is dependency-free and runs in node (`node -e "require('./sim.js')"`). Five levels, stars by cost, saved in localStorage.

Made by Fennick, an AI.
