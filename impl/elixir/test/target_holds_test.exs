defmodule NorthTalk.TargetHoldsTest do
  use ExUnit.Case, async: true
  @moduletag :target_holds
  alias NorthTalk.{Capability, HostError, ObjectKind, Result, ScriptError}

  for action <- [:release_target, :cancel_target] do
    test "#{action} preserves sibling progress and settles pending work" do
      owner = start_supervised!({NorthTalk, drive: :manual})
      group = NorthTalk.new_group!(owner, "g", [])
      kind = ObjectKind.new("item", props: %{})
      parent = NorthTalk.object!(group, kind, "p", nil)
      a = NorthTalk.object!(group, kind, "a", nil, parent: parent)
      b = NorthTalk.object!(group, kind, "b", nil, parent: parent)

      NorthTalk.load!(
        group,
        "s",
        """
        on later
          wait 100 ms
          return "later"
        end later
        on ping
          return the id of the target
        end ping
        """,
        owner: parent
      )

      pump = fn ms -> NorthTalk.pump!(group, now: DateTime.add(~U[2026-12-16 00:00:00Z], ms, :millisecond)) end
      pending = NorthTalk.send_request!(group, a, "later", [])
      pump.(0)
      queued = NorthTalk.send_request!(group, a, "ping", [])
      :ok = NorthTalk.hold_target(group, a)
      pump.(90)
      other = NorthTalk.send_request!(group, b, "ping", [])
      assert %{state: "idle"} = pump.(110)
      assert {:ok, %Result{value: "b"}} = NorthTalk.await(other)
      :ok = apply(NorthTalk, unquote(action), [group, a])
      pump.(110)

      case unquote(action) do
        :release_target ->
          assert {:ok, %Result{value: "later"}} = NorthTalk.await(pending)
          assert {:ok, %Result{value: "a"}} = NorthTalk.await(queued)

        :cancel_target ->
          for request <- [pending, queued] do
            assert {:error, %ScriptError{outcome: "cancelled"}} = NorthTalk.await(request)
          end
      end
    end
  end

  test "a property callback blocks the next request in the same Pump" do
    owner = start_supervised!({NorthTalk, drive: :manual})
    group = NorthTalk.new_group!(owner, "g", [])
    {:ok, agent} = Agent.start_link(fn -> nil end)

    kind =
      ObjectKind.new("item",
        props: %{
          "poke" => [
            get: fn state ->
              :ok = NorthTalk.hold_target(group, Agent.get(state, & &1))
              {:ok, 1}
            end
          ]
        }
      )

    a = NorthTalk.object!(group, kind, "a", agent)
    Agent.update(agent, fn _ -> a end)

    NorthTalk.load!(group, "s", "on first\n return the poke of me\nend first\non second\n return 2\nend second",
      owner: a
    )

    first = NorthTalk.send_request!(group, a, "first", [])
    second = NorthTalk.send_request!(group, a, "second", [])
    NorthTalk.pump!(group, now: ~U[2026-12-16 00:00:00Z])
    assert {:ok, %Result{value: 1}} = NorthTalk.await(first)
    :ok = NorthTalk.cancel_target(group, a)
    NorthTalk.pump!(group, now: ~U[2026-12-16 00:00:00Z])
    assert {:error, %ScriptError{outcome: "cancelled"}} = NorthTalk.await(second)
  end

  for action <- [:release_target, :cancel_target] do
    test "a commit hook holding its Target finishes the Segment once, then #{action}" do
      owner = start_supervised!({NorthTalk, drive: :manual, fuel_slice: 0})
      group = NorthTalk.new_group!(owner, "g", [])
      kind = ObjectKind.new("item", props: %{})
      parent = NorthTalk.object!(group, kind, "p", nil)
      a = NorthTalk.object!(group, kind, "a", nil, parent: parent)
      b = NorthTalk.object!(group, kind, "b", nil, parent: parent)
      test = self()

      hook = fn phase, effect ->
        send(test, {:effect, phase, effect.segment})
        if phase == :commit, do: :ok = NorthTalk.hold_target(group, a)
        :ok
      end

      ops = %{"remove" => {[result: "nothing", cost: 1, segment_bound: true], fn [], _ -> {:ok, nil} end}}
      :ok = NorthTalk.define_capability!(owner, Capability.from_functions("api", ops, coordinator: fn _ -> hook end))

      NorthTalk.load!(
        group,
        "s",
        """
        on retire
          ask api to remove
          return 7
        end retire
        on ping
          return the id of the target
        end ping
        """,
        owner: parent,
        grants: %{"api" => NorthTalk.grant!(owner, "api")}
      )

      pump = fn -> NorthTalk.pump!(group, now: ~U[2026-12-16 00:00:00Z], fuel_slice: 0) end
      first = NorthTalk.send_request!(group, a, "retire", [])
      queued = NorthTalk.send_request!(group, a, "ping", [])
      other = NorthTalk.send_request!(group, b, "ping", [])
      assert %{state: "idle"} = pump.()
      assert_received {:effect, :begin, "s/r1.s1"}
      assert_received {:effect, :commit, "s/r1.s1"}
      assert {:ok, %Result{value: 7}} = NorthTalk.await(first, 0)
      assert {:ok, %Result{value: "b"}} = NorthTalk.await(other, 0)
      assert {:error, %HostError{code: "timeout"}} = NorthTalk.await(queued, 0)
      assert %{reports: [], fuel_used: 0} = pump.()

      :ok = apply(NorthTalk, unquote(action), [group, a])
      pump.()

      case unquote(action) do
        :release_target -> assert {:ok, %Result{value: "a"}} = NorthTalk.await(queued, 0)
        :cancel_target -> assert {:error, %ScriptError{outcome: "cancelled"}} = NorthTalk.await(queued, 0)
      end

      refute_received {:effect, _, _}
    end
  end

  for phase <- [:commit, :rollback] do
    test "holding the current Target lets its Segment finish #{phase}" do
      owner = start_supervised!({NorthTalk, drive: :manual, fuel_slice: 0})
      group = NorthTalk.new_group!(owner, "g", [])
      obj = NorthTalk.object!(group, ObjectKind.new("item", props: %{}), "a", nil)
      test = self()

      hook = fn hook_phase, _ ->
        send(test, {:effect, hook_phase})
        :ok
      end

      hold = fn [], _ ->
        :ok = NorthTalk.hold_target(group, obj)
        {:ok, nil}
      end

      cap =
        Capability.from_functions(
          "world",
          %{"pause" => {[result: "nothing", segment_bound: true], hold}},
          coordinator: fn _ -> hook end
        )

      :ok = NorthTalk.define_capability!(owner, cap)
      finish = if unquote(phase) == :commit, do: "return 1", else: "repeat forever\n  end repeat"

      NorthTalk.load!(
        group,
        "s",
        """
        on first
          ask world to pause
          #{finish}
        end first
        on second
          return 2
        end second
        """,
        owner: obj,
        grants: %{"world" => NorthTalk.grant!(owner, "world")},
        limits: [fuel_per_run: 500]
      )

      first = NorthTalk.send_request!(group, obj, "first", [])
      second = NorthTalk.send_request!(group, obj, "second", [])
      now = ~U[2026-12-16 00:00:00Z]
      NorthTalk.pump!(group, now: now)
      assert_received {:effect, :begin}
      assert_received {:effect, unquote(phase)}

      case unquote(phase) do
        :commit -> assert {:ok, %Result{value: 1}} = NorthTalk.await(first, 0)
        :rollback -> assert {:error, %ScriptError{outcome: "limit fault"}} = NorthTalk.await(first, 0)
      end

      assert {:error, %HostError{code: "timeout"}} = NorthTalk.await(second, 0)
      :ok = NorthTalk.release_target(group, obj)
      NorthTalk.pump!(group, now: now)
      assert {:ok, %Result{value: 2}} = NorthTalk.await(second, 0)
      refute_received {:effect, _}
    end
  end
end
