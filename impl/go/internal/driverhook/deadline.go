// Package driverhook connects the Pool to deadline changes between Pumps.
package driverhook

import "time"

// Bind is installed by northtalk and called before the Pool publishes a Group.
var Bind func(group any, update func(time.Time))

// DeferPump remembers a scheduled turn while the Group is reserved.
var DeferPump func(group any) bool
