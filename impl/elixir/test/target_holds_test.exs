defmodule NorthTalk.TargetHoldsTest do
  use ExUnit.Case, async: true
  @moduletag :target_holds
  alias NorthTalk.{ObjectKind, Result, ScriptError}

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
end
