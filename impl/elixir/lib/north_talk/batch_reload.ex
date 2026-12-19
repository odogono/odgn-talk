defmodule NorthTalk.ReloadPlan do
  @moduledoc "An opaque review of a frozen proposal on one live Group."
  @opaque t :: %__MODULE__{group: NorthTalk.Group.t(), token: String.t()}
  defstruct [:group, :token]
end

defmodule NorthTalk.PreparedReload do
  @moduledoc """
  A reservation on one Group. Pass it to `NorthTalk.publish/1` or
  `NorthTalk.abort/1`. Each carried binding has a Script name, variable name
  and decoded value. Keep the attempt id outside the preparing process.
  """
  defstruct [:group, :token, :attempt_id, :findings, :changes, :carried, status: :prepared]
end
