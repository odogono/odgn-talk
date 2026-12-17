defmodule NorthTalk.CancelCausalWorkTest do
  use ExUnit.Case, async: true
  @moduletag :cancel_causal_work
  alias NorthTalk.{HostError, Result, ScriptError}

  test "plain queued and nested Deliveries leave independent waits on both Scripts" do
    owner = start_supervised!({NorthTalk, drive: :manual})
    g = NorthTalk.new_group!(owner, "g", [])

    slow = """
    on slow
      wait 2 s
      return "done"
    end slow
    """

    NorthTalk.load!(
      g,
      "bell",
      slow <>
        """
        on leak
          send child to other
          wait 1 s
        end leak
        """,
      []
    )

    NorthTalk.load!(
      g,
      "other",
      slow <>
        """
        on child
          wait 1 s
        end child
        """,
      []
    )

    now = ~U[2026-12-17 00:00:00Z]
    keep = for name <- ["bell", "other"], do: NorthTalk.send_request!(g, name, "slow", [])
    %{next_deadline: two} = NorthTalk.pump!(g, now: now)
    {:ok, queued} = NorthTalk.deliver(g, "bell", "leak")

    assert {:ok, %{next_deadline: ^two, reports: [%{"delivery" => ^queued, "outcome" => "cancelled"} | _]}} =
             NorthTalk.cancel_causal_work(g, [queued])

    {:ok, started} = NorthTalk.deliver(g, "bell", "leak")
    refute NorthTalk.pump!(g, now: now).next_deadline == two
    assert {:ok, %{next_deadline: ^two, reports: reports}} = NorthTalk.cancel_causal_work(g, [started])

    assert ["bell", "other"] ==
             for(%{"kind" => "run end", "script" => name, "outcome" => "cancelled"} <- reports, do: name)

    assert %{reports: []} = NorthTalk.pump!(g, now: DateTime.add(now, 1))
    NorthTalk.pump!(g, now: DateTime.add(now, 2))
    for request <- keep, do: assert({:ok, %Result{value: "done"}} = NorthTalk.await(request))
    assert %{reports: []} = NorthTalk.pump!(g, now: DateTime.add(now, 3))
  end

  test "an unexpanded Broadcast Decision settles as undecided" do
    owner = start_supervised!({NorthTalk, drive: :manual})
    g = NorthTalk.new_group!(owner, "g", [])
    {:ok, pending} = NorthTalk.decide_broadcast(g, "go")

    assert {:ok, %{reports: [%{"kind" => "broadcast cancelled"}, %{"kind" => "decided"}], next_deadline: nil}} =
             NorthTalk.cancel_causal_work(g, [pending.delivery])

    assert {:ok, %NorthTalk.Verdict{verdict: :undecided, undecided: []}} = NorthTalk.await(pending)
  end

  test "manual cancellation settles once and leaves the independent deadline intact" do
    owner = start_supervised!({NorthTalk, drive: :manual, reports_to: self()})
    g = NorthTalk.new_group!(owner, "g", [])

    NorthTalk.load!(
      g,
      "bell",
      """
      on slow
        wait 2000 ms
        return "done"
      end slow
      on leak
        wait 1000 ms
        return "leaked"
      end leak
      """,
      []
    )

    slow = NorthTalk.send_request!(g, "bell", "slow", [])
    leak = NorthTalk.send_request!(g, "bell", "leak", [])
    now = ~U[2026-12-17 00:00:00Z]
    NorthTalk.pump!(g, now: now)
    assert {:error, %HostError{code: "invalid value"}} = NorthTalk.cancel_causal_work(g, [slow.delivery, "d0"])
    assert {:ok, %{reports: reports, next_deadline: deadline}} = NorthTalk.cancel_causal_work(g, [leak.delivery])
    assert DateTime.from_iso8601(deadline) == {:ok, DateTime.add(now, 2), 0}
    assert [%{"kind" => "run end", "outcome" => "cancelled"} | _] = reports
    assert_receive {:north_talk, ^g, %{"kind" => "run end", "outcome" => "cancelled"}}
    assert {:error, %ScriptError{outcome: "cancelled"}} = NorthTalk.await(leak)
    late = NorthTalk.send_request!(g, "bell", "leak", [])
    :ok = NorthTalk.release_pending(late)
    assert {:ok, %{reports: [%{"outcome" => "cancelled"} | _]}} = NorthTalk.cancel_causal_work(g, [late.delivery])
    assert {:error, %HostError{code: "pending released"}} = NorthTalk.await(late)
    assert %{reports: []} = NorthTalk.pump!(g, now: DateTime.add(now, 1))
    NorthTalk.pump!(g, now: DateTime.add(now, 2))
    assert {:ok, %Result{value: "done"}} = NorthTalk.await(slow)
  end
end
