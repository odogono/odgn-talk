# Guard tests run within the waiting Run's limits

A pending `wait for` runs its test body when a message is dispatched, and
charges it to the waiting Run. Since the first `wait for` work (#168), that
charge was uncapped: the Run faulted at its next instruction only once it
resumed. A waiter whose Guard kept rejecting messages never resumed, so its
Fuel could grow past Fuel per Run without bound, limited only by each Pump's
slice and cap. [#2618](https://github.com/odogono/odgn-talk/issues/2618)
found a Run with `fuelPerRun: 14` ending at 20, and a shared Work Group pool
([#2609](../research/core-tracked-work-groups.md)) would need the same rule.

A test now runs within what the waiting Run has left of its Fuel per Run (or
Cleanup Budget) and its Allocation per Run. Each instruction is checked
before its charge, as everywhere else ([chapter 6](../../spec/06-errors-and-limits.md#limits)).
If the test can't cover a charge, observation stops for that wait: its later
branches are not tested, the message does not fire it, and a Decision it
carries is not allowed by it. The Fuel the test spent before the refused
instruction stays charged.

The waiting Run then faults at its `wait for`, with `limit=fuel` or
`limit=alloc`, when it next takes its turn, as a reissued call whose Charge
is refused faults at its call. Ending it during observation would put its
`run end` inside another Script's dispatch. The pending fault is a
resumption, so a save between observation and that turn keeps it: save
format 9 reads tag 14 as a Fuel fault at the wait or call and adds tag 17
for an allocation fault.

Other limits a test can reach, such as Call Depth, still only fail the test.
