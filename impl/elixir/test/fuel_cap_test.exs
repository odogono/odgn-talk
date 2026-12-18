defmodule NorthTalk.FuelCapTest do
  use ExUnit.Case, async: true
  alias NorthTalk.{Pumped, TestTransport, TestWire}

  # A Fuel Cap bounds the Fuel all of a Group's Scripts spend in one Pump,
  # where a Fuel Slice bounds each Script's (#2610).

  @source """
  on spin
    put 0 into total
    repeat for each i in 1..100000
      put total + i into total
    end repeat
  end spin
  """

  @now ~U[2026-12-18 00:00:00Z]

  defp start(opts \\ []) do
    observer = self()

    on_exchange = fn _, bytes, next ->
      request = TestWire.decode(bytes)

      if request["m"] in ["pump", "request-pump"],
        do: send(observer, {:fuel, request["m"], request |> Map.new() |> Map.take(["fuelSlice", "fuelCap"])})

      next.()
    end

    {:ok, owner} = NorthTalk.start_link([drive: :manual, transport: TestTransport, on_exchange: on_exchange] ++ opts)
    group = NorthTalk.new_group!(owner, "g", [])
    "a" = NorthTalk.load!(group, "a", @source, [])
    "b" = NorthTalk.load!(group, "b", @source, [])
    group
  end

  # The Fuel the first Script spends alone before a Fuel Slice of 100 preempts
  # it. A whole instruction's charge applies at once, so this passes 100 by
  # at most one instruction, and a cap of 100 must stop at the same point.
  defp alone do
    group = start()
    {:ok, _} = NorthTalk.deliver(group, "a", "spin", [])
    %{state: "sliced", fuel_used: used} = NorthTalk.pump!(group, now: @now, fuel_slice: 100)
    used
  end

  # The cap is spent inside the first Script's Run: it is preempted, the Pump
  # ends, and the second Script never takes a turn.
  defp assert_capped(%{state: state, fuel_used: used}, group) do
    assert state == "sliced"
    assert used >= 100 and used == alone()
    assert [%{id: "a/r1", script: "a", status: "preempted"}] = NorthTalk.live_runs!(group)
  end

  test "a Pump's Fuel Cap bounds the Group with slicing off" do
    group = start()
    {:ok, _} = NorthTalk.broadcast(group, "spin")
    pump = NorthTalk.pump!(group, now: @now, fuel_slice: 0, fuel_cap: 100)
    assert_receive {:fuel, "pump", %{"fuelSlice" => 0, "fuelCap" => 100}}
    assert_capped(pump, group)
  end

  test "a Fuel Slice alone lets every Script take a turn" do
    group = start()
    {:ok, _} = NorthTalk.broadcast(group, "spin")
    assert %{state: "sliced", fuel_used: used} = NorthTalk.pump!(group, now: @now, fuel_slice: 100)
    assert_receive {:fuel, "pump", fuel} when not is_map_key(fuel, "fuelCap")
    assert used >= 200
    assert [%{script: "a", status: "preempted"}, %{script: "b", status: "preempted"}] = NorthTalk.live_runs!(group)
  end

  test "the owner's Fuel Cap applies unless a Pump overrides it" do
    group = start(fuel_slice: 0, fuel_cap: 100)
    {:ok, _} = NorthTalk.broadcast(group, "spin")
    assert_capped(NorthTalk.pump!(group, now: @now), group)

    assert %{fuel_used: used} = NorthTalk.pump!(group, now: @now, fuel_cap: 1_000)
    assert_receive {:fuel, "pump", %{"fuelCap" => 1_000}}
    assert used >= 1_000 and used < 1_100
  end

  test "a combined request carries the Fuel Cap" do
    group = start()
    {:ok, _} = NorthTalk.broadcast(group, "spin")

    assert {:ok, %Pumped{pump: {:ok, pump}}} =
             NorthTalk.request_pump(group, "b", "spin", [], now: @now, fuel_slice: 0, fuel_cap: 100)

    assert_receive {:fuel, "request-pump", %{"fuelSlice" => 0, "fuelCap" => 100}}
    assert_capped(pump, group)
  end
end
