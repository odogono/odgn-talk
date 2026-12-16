defmodule NorthTalk.TargetHoldsTest do
  use ExUnit.Case, async: true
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
end
