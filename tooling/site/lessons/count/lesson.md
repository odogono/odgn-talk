# Keep count

The keeper logs every signal sent from the tower. Tonight the log shows more signals than the crew saw.

## Action

What will `signals` show after two clicks? Click the tower twice, waiting for darkness between clicks. Then press Run and compare the numbers.

## Explanation

`signals` is a Script Variable. It starts at zero and remembers its value between clicks. Run starts a fresh scene and sends one click. Reset starts fresh without clicking.

## Challenge

Fix the log so it counts each click once. Start at zero and aim for 1, 2, 3 on successive clicks.

## Hint

Find `add 2 to signals`. How much should one click add to the previous total?

## Solution

Use `add 1 to signals`. Press Run to try your edit. When the light goes out, open Inspect and choose Step through. Press Step until the highlight moves past `add` and watch the total change.

## For programmers

Each click starts a separate Run. The Runs share the Script Variable, while each Run has its own local variables.
