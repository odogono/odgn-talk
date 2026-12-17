defmodule NorthTalk.TargetRetirementTest do
  use ExUnit.Case, async: true
  @moduletag :target_retirement
  alias NorthTalk.{HostError, ObjectKind, Result, ScriptError}

  # The reproduction from #2573: a separate, live Script reads a retired
  # Target's Component as Nothing, while sends to it are refused for good.
  test "a surviving Run reads a retired Target as Nothing and later sends are refused" do
    owner = start_supervised!({NorthTalk, drive: :manual})
    group = NorthTalk.new_group!(owner, "g", [])
    {:ok, reads} = Agent.start_link(fn -> 0 end)

    kind =
      ObjectKind.new("item",
        props: %{
          "label" => [
            get_cost: 1,
            get: fn _ ->
              Agent.update(reads, &(&1 + 1))
              {:ok, nil}
            end
          ]
        }
      )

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

    NorthTalk.load!(group, "reader", "on probe old\n  return the label of old is nothing\nend probe", [])

    pump = fn ms -> NorthTalk.pump!(group, now: DateTime.add(~U[2026-12-16 00:00:00Z], ms, :millisecond)) end
    pending = NorthTalk.send_request!(group, a, "later", [])
    pump.(0)
    :ok = NorthTalk.retire_target(group, a)
    late = NorthTalk.send_request!(group, a, "ping", [])
    other = NorthTalk.send_request!(group, b, "ping", [])
    pump.(10)

    assert {:error, %ScriptError{outcome: "cancelled"}} = NorthTalk.await(pending)
    assert {:error, %HostError{code: "target retired"}} = NorthTalk.await(late)
    assert {:ok, %Result{value: "b"}} = NorthTalk.await(other)

    probe = NorthTalk.send_request!(group, "reader", "probe", [a])
    pump.(20)
    assert {:ok, %Result{value: true}} = NorthTalk.await(probe)
    assert Agent.get(reads, & &1) == 0

    # A fresh send after the cancellation has drained is refused at the call.
    assert {:error, %HostError{code: "target retired"}} = NorthTalk.send_request(group, a, "ping", [])
  end
end
